import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  ConversionCanceledError,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  WebMOutputFormat,
  canEncodeAudio,
  canEncodeVideo,
} from 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';

import {
  BITRATE_MANTISSAS,
  CODEC_CONTAINER,
  DEC_MB,
  SIZE_MANTISSAS,
  applyMagneticSnap,
  buildOutputFilename,
  bytesFromVideoKbps,
  classifyQuality,
  computeEffectiveBpp,
  computeModelBounds,
  formatBitrate,
  formatSizeDual,
  formatSizePrimary,
  generateCleanStops,
  getShortEdgeLadder,
  pickAdaptiveDefault,
  pickDefaultAudioKbps,
  pickQuickChips,
  posToVal,
  valToPos,
  videoKbpsFromBytes,
} from './recompress-math.js';

const LARGE_BUFFER_WARN_BYTES = 200 * DEC_MB;

const el = {
  form: document.getElementById('recompressForm'),
  dropZone: document.getElementById('dropZone'),
  fileInput: document.getElementById('fileInput'),
  fileMeta: document.getElementById('fileMeta'),
  chipRow: document.getElementById('chipRow'),
  sizeRange: document.getElementById('sizeRange'),
  sizeNum: document.getElementById('sizeNum'),
  sizeDualBadge: document.getElementById('sizeDualBadge'),
  sizeSnapBadge: document.getElementById('sizeSnapBadge'),
  bitrateRange: document.getElementById('bitrateRange'),
  bitrateNum: document.getElementById('bitrateNum'),
  bitrateBadge: document.getElementById('bitrateBadge'),
  bitrateSnapBadge: document.getElementById('bitrateSnapBadge'),
  budgetSummary: document.getElementById('budgetSummary'),
  guardBanner: document.getElementById('guardBanner'),
  guardIcon: document.getElementById('guardIcon'),
  guardText: document.getElementById('guardText'),
  rescueBtn: document.getElementById('rescueBtn'),
  ramNotice: document.getElementById('ramNotice'),
  codecSelect: document.getElementById('codecSelect'),
  scaleSelect: document.getElementById('scaleSelect'),
  fpsSelect: document.getElementById('fpsSelect'),
  audioSelect: document.getElementById('audioSelect'),
  startBtn: document.getElementById('startBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
  progress: document.getElementById('progress'),
  status: document.getElementById('status'),
  resultPanel: document.getElementById('resultPanel'),
  resultSummary: document.getElementById('resultSummary'),
  retryTighterBtn: document.getElementById('retryTighterBtn'),
  downloadLink: document.getElementById('downloadLink'),
};

const state = {
  probeId: 0,
  file: null,
  sourceInfo: null,
  codecSupport: { vp9: true, avc: true, vp8: true },
  audioSupport: { aac: true, opus: true },
  owner: 'size',
  targetSizeMB: 20,
  targetVideoKbps: 2400,
  snappedSize: false,
  snappedBitrate: false,
  targetShortEdge: 0,
  targetFps: 0,
  audioKbps: 128,
  shiftHeld: false,
  keyboardStepping: false,
  activeConversion: null,
  isConverting: false,
  objectUrl: null,
  lastComputed: null,
};

function formatDuration(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`;
}

function syncRangeCss(input) {
  input.style.setProperty('--attr-min', input.min || '0');
  input.style.setProperty('--attr-max', input.max || '1000');
  input.style.setProperty('--control-value', input.value);
}

function revokeObjectUrl() {
  if (state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
  }
}

function resetResult() {
  revokeObjectUrl();
  el.downloadLink.removeAttribute('href');
  el.downloadLink.hidden = true;
  el.retryTighterBtn.hidden = true;
  el.resultPanel.hidden = true;
  el.resultSummary.textContent = '';
}

function resolveAudioCodec(container) {
  if (!state.sourceInfo?.hasAudio || state.audioKbps <= 0) return null;
  if (container === 'mp4') {
    if (state.audioSupport.aac) return 'aac';
    if (state.audioSupport.opus) return 'opus';
    return null;
  }
  return state.audioSupport.opus ? 'opus' : null;
}

function setConvertingLock(locked) {
  state.isConverting = locked;
  for (const btn of el.chipRow.querySelectorAll('button')) {
    btn.disabled = locked;
  }
  el.rescueBtn.disabled = locked;
  syncOptionControls();
}

function syncOptionControls() {
  const hasSource = Boolean(state.sourceInfo);
  const locked = state.isConverting;
  const codec = el.codecSelect.value;
  const container = CODEC_CONTAINER[codec] || 'webm';

  el.fileInput.disabled = locked;
  el.codecSelect.disabled = locked;
  el.sizeRange.disabled = locked || !hasSource;
  el.sizeNum.disabled = locked || !hasSource;
  el.bitrateRange.disabled = locked || !hasSource;
  el.bitrateNum.disabled = locked || !hasSource;
  el.scaleSelect.disabled = locked || !hasSource;
  el.fpsSelect.disabled = locked || !hasSource || (state.sourceInfo?.fps ?? 30) <= 30;
  el.startBtn.disabled = locked || !hasSource || !state.codecSupport[codec];
  el.cancelBtn.hidden = !locked;

  // Enforce audio availability and MP4 AAC minimum (96 kbps)
  const hasAudio = Boolean(state.sourceInfo?.hasAudio);
  const canEncodeAnyAudio = hasAudio && Boolean(resolveAudioCodec(container) || state.audioSupport.opus || state.audioSupport.aac);
  el.audioSelect.disabled = locked || !hasSource || !hasAudio || !canEncodeAnyAudio;

  const opt64 = el.audioSelect.querySelector('option[value="64"]');
  if (opt64) {
    const aacMinEnforced = container === 'mp4' && state.audioSupport.aac;
    opt64.disabled = aacMinEnforced;
    opt64.textContent = aacMinEnforced ? '64 kbps (WebM / Opus only)' : '64 kbps';
    if (aacMinEnforced && state.audioKbps === 64) {
      state.audioKbps = 96;
    }
  }
  if (!hasAudio || !canEncodeAnyAudio) {
    state.audioKbps = 0;
  }
  el.audioSelect.value = String(state.audioKbps);
}

function populateScaleAndFpsSelects(src) {
  const ladder = getShortEdgeLadder(src.width, src.height);
  el.scaleSelect.innerHTML = '';
  const origOpt = document.createElement('option');
  origOpt.value = '0';
  origOpt.textContent = `Original (${src.width}×${src.height})`;
  el.scaleSelect.appendChild(origOpt);
  for (const edge of ladder) {
    const opt = document.createElement('option');
    opt.value = String(edge);
    opt.textContent = `${edge}p short edge`;
    el.scaleSelect.appendChild(opt);
  }
  if (!ladder.includes(state.targetShortEdge)) {
    state.targetShortEdge = 0;
  }
  el.scaleSelect.value = String(state.targetShortEdge);

  el.fpsSelect.innerHTML = '';
  const origFpsOpt = document.createElement('option');
  origFpsOpt.value = '0';
  origFpsOpt.textContent = `Original (${Math.round(src.fps)} fps)`;
  el.fpsSelect.appendChild(origFpsOpt);
  if (src.fps > 30.5) {
    const fps30 = document.createElement('option');
    fps30.value = '30';
    fps30.textContent = '30 fps (smoother compression)';
    el.fpsSelect.appendChild(fps30);
  }
  if (state.targetFps && src.fps <= 30.5) {
    state.targetFps = 0;
  }
  el.fpsSelect.value = String(state.targetFps);
}

function renderUI() {
  if (!state.sourceInfo) {
    syncOptionControls();
    return;
  }
  syncOptionControls();

  const src = state.sourceInfo;
  const codec = el.codecSelect.value;
  const container = CODEC_CONTAINER[codec] || 'webm';
  const bounds = computeModelBounds(src, {
    codec,
    targetShortEdge: state.targetShortEdge,
    targetFps: state.targetFps,
    audioKbps: state.audioKbps,
  });

  const sizeStops = generateCleanStops(bounds.minSizeMB, bounds.maxSizeMB, SIZE_MANTISSAS, -2, 4);
  const bitrateStops = generateCleanStops(bounds.minVideoKbps, bounds.maxVideoKbps, BITRATE_MANTISSAS, 1, 5);

  if (state.owner === 'size') {
    state.targetSizeMB = Math.min(bounds.maxSizeMB, Math.max(bounds.minSizeMB, state.targetSizeMB));
    const vRaw = videoKbpsFromBytes(state.targetSizeMB * DEC_MB, bounds.audioKbps, bounds.dur, container);
    state.targetVideoKbps = Math.min(bounds.maxVideoKbps, Math.max(bounds.minVideoKbps, Math.round(vRaw)));
  } else {
    state.targetVideoKbps = Math.min(bounds.maxVideoKbps, Math.max(bounds.minVideoKbps, Math.round(state.targetVideoKbps)));
    const bytes = bytesFromVideoKbps(state.targetVideoKbps, bounds.audioKbps, bounds.dur, container);
    state.targetSizeMB = Math.min(bounds.maxSizeMB, Math.max(bounds.minSizeMB, bytes / DEC_MB));
  }

  const targetBytes = state.targetSizeMB * DEC_MB;
  const vKbps = state.targetVideoKbps;
  const effBpp = computeEffectiveBpp(vKbps, bounds.targetW, bounds.targetH, bounds.fps, codec);

  state.lastComputed = { bounds, sizeStops, bitrateStops, targetBytes, vKbps, effBpp };

  // Quick-target chips (only strictly viable stops)
  const chips = pickQuickChips(bounds, sizeStops);
  el.chipRow.innerHTML = '';
  if (chips.length) {
    el.chipRow.hidden = false;
    const lbl = document.createElement('span');
    lbl.className = 'chip-label';
    lbl.textContent = 'Targets:';
    el.chipRow.appendChild(lbl);
    for (const chipMB of chips) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn';
      btn.textContent = formatSizePrimary(chipMB);
      btn.disabled = state.isConverting;
      const isActive = Math.abs(state.targetSizeMB - chipMB) / Math.max(0.01, chipMB) < 0.02;
      btn.setAttribute('aria-pressed', String(isActive));
      btn.addEventListener('click', () => {
        state.owner = 'size';
        state.targetSizeMB = chipMB;
        state.snappedSize = true;
        state.snappedBitrate = false;
        renderUI();
      });
      el.chipRow.appendChild(btn);
    }
  } else {
    el.chipRow.hidden = true;
  }

  // Size slider + dual readout
  const sizePos = Math.round(valToPos(state.targetSizeMB, bounds.minSizeMB, bounds.maxSizeMB));
  el.sizeRange.value = String(sizePos);
  syncRangeCss(el.sizeRange);
  const pctOfSrc = Math.round((targetBytes / bounds.sourceBytes) * 100);
  const dualText = formatSizeDual(targetBytes);
  el.sizeDualBadge.textContent = `${dualText} · ${pctOfSrc}%`;
  el.sizeRange.setAttribute('aria-valuetext', `${dualText}, ${pctOfSrc}% of source`);
  el.sizeSnapBadge.hidden = !state.snappedSize;
  if (document.activeElement !== el.sizeNum) {
    el.sizeNum.value = state.targetSizeMB >= 10
      ? String(Number(state.targetSizeMB.toFixed(1)))
      : String(Number(state.targetSizeMB.toFixed(2)));
  }
  el.sizeNum.min = String(Number(bounds.minSizeMB.toFixed(2)));
  el.sizeNum.max = String(Number(bounds.maxSizeMB.toFixed(2)));

  // Bitrate slider
  const brPos = Math.round(valToPos(vKbps, bounds.minVideoKbps, bounds.maxVideoKbps));
  el.bitrateRange.value = String(brPos);
  syncRangeCss(el.bitrateRange);
  const brText = formatBitrate(vKbps);
  el.bitrateBadge.textContent = brText;
  el.bitrateRange.setAttribute('aria-valuetext', brText);
  el.bitrateSnapBadge.hidden = !state.snappedBitrate;
  if (document.activeElement !== el.bitrateNum) {
    el.bitrateNum.value = String(Math.round(vKbps));
  }
  el.bitrateNum.min = String(bounds.minVideoKbps);
  el.bitrateNum.max = String(bounds.maxVideoKbps);

  // Concise single-line budget summary
  const activeAudioCodec = resolveAudioCodec(container);
  let audioText = 'Muted';
  if (src.hasAudio && bounds.audioKbps > 0 && activeAudioCodec) {
    audioText = `${bounds.audioKbps} kbps ${activeAudioCodec.toUpperCase()}`;
  } else if (src.hasAudio && !activeAudioCodec && bounds.audioKbps > 0) {
    audioText = 'Discarded (browser audio encoder unavailable)';
  }
  el.budgetSummary.textContent = [
    `Video ${brText}`,
    `Audio ${audioText}`,
    `${bounds.targetW}×${bounds.targetH} @ ${Math.round(bounds.fps)} fps`,
    `Est. ${dualText}`,
  ].join(' · ');

  // Guardrail banner + 1-click rescue
  const verdict = classifyQuality(effBpp, bounds, src, {
    canEncodeAac: state.audioSupport.aac,
  });
  el.guardBanner.hidden = false;
  el.guardBanner.dataset.level = verdict.level;
  el.guardIcon.textContent = verdict.icon;
  el.guardText.textContent = verdict.text;
  if (verdict.rescue) {
    el.rescueBtn.hidden = false;
    el.rescueBtn.textContent = verdict.rescue.label;
    el.rescueBtn.disabled = state.isConverting;
    el.rescueBtn.onclick = () => {
      if (verdict.rescue.type === 'scale') {
        state.targetShortEdge = verdict.rescue.shortEdge;
        el.scaleSelect.value = String(state.targetShortEdge);
      } else if (verdict.rescue.type === 'fps') {
        state.targetFps = verdict.rescue.fps;
        el.fpsSelect.value = String(state.targetFps);
      } else if (verdict.rescue.type === 'audio') {
        state.audioKbps = verdict.rescue.audioKbps;
        el.audioSelect.value = String(state.audioKbps);
      }
      renderUI();
    };
  } else {
    el.rescueBtn.hidden = true;
    el.rescueBtn.onclick = null;
  }

  // Large-buffer warning when File System Access streaming is unavailable
  if (!('showSaveFilePicker' in window) && targetBytes > LARGE_BUFFER_WARN_BYTES) {
    el.ramNotice.hidden = false;
    el.ramNotice.textContent = `Large output note: without direct disk streaming, this browser buffers ~${formatSizeDual(targetBytes)} in memory while muxing.`;
  } else {
    el.ramNotice.hidden = true;
  }
}

async function detectCapabilities() {
  if (!('VideoEncoder' in globalThis)) {
    state.codecSupport = { vp9: false, avc: false, vp8: false };
    state.audioSupport = { aac: false, opus: false };
    el.fileMeta.textContent = 'WebCodecs VideoEncoder is not supported in this browser.';
    syncOptionControls();
    return;
  }

  const [vp9, avc, vp8, aac, opus] = await Promise.all([
    canEncodeVideo('vp9').catch(() => false),
    canEncodeVideo('avc').catch(() => false),
    canEncodeVideo('vp8').catch(() => false),
    canEncodeAudio('aac').catch(() => false),
    canEncodeAudio('opus').catch(() => false),
  ]);
  state.codecSupport = { vp9, avc, vp8 };
  state.audioSupport = { aac, opus };

  for (const opt of el.codecSelect.options) {
    const ok = Boolean(state.codecSupport[opt.value]);
    opt.disabled = !ok;
    if (!ok && !opt.textContent.includes('(Unsupported)')) {
      opt.textContent += ' (Unsupported)';
    }
  }
  if (el.codecSelect.selectedOptions[0]?.disabled) {
    const firstSupported = Array.from(el.codecSelect.options).find((o) => !o.disabled);
    if (firstSupported) el.codecSelect.value = firstSupported.value;
  }
  syncOptionControls();
}

async function probeFile(file) {
  const myProbeId = ++state.probeId;
  state.file = file;
  state.sourceInfo = null;
  state.targetShortEdge = 0;
  state.targetFps = 0;
  resetResult();
  syncOptionControls();

  if (!('VideoEncoder' in globalThis)) {
    el.status.textContent = 'WebCodecs is unavailable in this browser.';
    return;
  }

  el.progress.removeAttribute('value');
  el.fileMeta.textContent = `Inspecting ${file.name}…`;
  el.status.textContent = 'Reading video metadata…';

  let input = null;
  try {
    input = new Input({
      source: new BlobSource(file),
      formats: ALL_FORMATS,
    });

    const videoTrack = await input.getPrimaryVideoTrack();
    if (myProbeId !== state.probeId) return;
    if (!videoTrack) {
      throw new Error('No video track found in this file.');
    }

    const decodable = await videoTrack.canDecode();
    if (myProbeId !== state.probeId) return;
    if (!decodable) {
      throw new Error('This browser cannot decode the source video codec.');
    }

    let durationSec = await videoTrack.getDurationFromMetadata();
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      durationSec = await input.getDurationFromMetadata();
    }
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      durationSec = await videoTrack.computeDuration();
    }
    if (myProbeId !== state.probeId) return;
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new Error('Could not determine a positive video duration.');
    }

    const [width, height, fpsMetrics, audioTrack] = await Promise.all([
      videoTrack.getDisplayWidth(),
      videoTrack.getDisplayHeight(),
      videoTrack.computeFrameRateMetrics({ targetPacketCount: 256 }).catch(() => null),
      input.getPrimaryAudioTrack(),
    ]);
    if (myProbeId !== state.probeId) return;

    const rawFps = fpsMetrics?.bestGuessFrameRate || fpsMetrics?.averageFrameRate || 30;
    const fps = Number.isFinite(rawFps) && rawFps > 0 ? Math.min(240, Math.max(1, rawFps)) : 30;
    const hasAudio = Boolean(audioTrack && (await audioTrack.canDecode().catch(() => false)));
    if (myProbeId !== state.probeId) return;

    const sourceInfo = {
      name: file.name,
      sizeBytes: file.size,
      durationSec,
      width,
      height,
      fps,
      hasAudio,
    };
    state.sourceInfo = sourceInfo;

    const codec = el.codecSelect.value;
    state.audioKbps = pickDefaultAudioKbps(sourceInfo, codec, state.audioSupport.aac);
    populateScaleAndFpsSelects(sourceInfo);

    const bounds = computeModelBounds(sourceInfo, {
      codec,
      audioKbps: state.audioKbps,
    });
    const sizeStops = generateCleanStops(bounds.minSizeMB, bounds.maxSizeMB, SIZE_MANTISSAS, -2, 4);
    state.owner = 'size';
    state.targetSizeMB = pickAdaptiveDefault(sourceInfo, bounds, sizeStops);
    state.snappedSize = true;
    state.snappedBitrate = false;

    const sourceKbps = (file.size * 8) / (durationSec * 1000);
    el.fileMeta.textContent = [
      formatSizeDual(file.size),
      formatDuration(durationSec),
      `${width}×${height} @ ${Math.round(fps)} fps`,
      formatBitrate(sourceKbps),
      hasAudio ? 'Audio present' : 'Silent',
    ].join(' · ');

    el.progress.value = 0;
    el.status.textContent = 'Ready to compress.';
    renderUI();
  } catch (err) {
    if (myProbeId !== state.probeId) return;
    console.error(err);
    el.progress.value = 0;
    el.fileMeta.textContent = `Could not inspect file: ${err.message}`;
    el.status.textContent = 'Select a supported MP4, MOV, WebM, or MKV file.';
    syncOptionControls();
  } finally {
    if (input) input.dispose();
  }
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Shift') state.shiftHeld = true;
});
window.addEventListener('keyup', (e) => {
  if (e.key === 'Shift') state.shiftHeld = false;
});

for (const rangeEl of [el.sizeRange, el.bitrateRange]) {
  rangeEl.addEventListener('pointerdown', () => {
    state.keyboardStepping = false;
  });
  rangeEl.addEventListener('keydown', (e) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      state.keyboardStepping = true;
    }
  });
}

el.sizeRange.addEventListener('input', () => {
  if (!state.lastComputed) return;
  const { bounds, sizeStops } = state.lastComputed;
  const raw = posToVal(Number(el.sizeRange.value), bounds.minSizeMB, bounds.maxSizeMB);
  const bypass = state.shiftHeld || state.keyboardStepping;
  const res = applyMagneticSnap(raw, sizeStops, bounds.minSizeMB, bounds.maxSizeMB, bypass);
  state.owner = 'size';
  state.targetSizeMB = res.value;
  state.snappedSize = res.snapped;
  state.snappedBitrate = false;
  renderUI();
});

el.bitrateRange.addEventListener('input', () => {
  if (!state.lastComputed) return;
  const { bounds, bitrateStops } = state.lastComputed;
  const raw = posToVal(Number(el.bitrateRange.value), bounds.minVideoKbps, bounds.maxVideoKbps);
  const bypass = state.shiftHeld || state.keyboardStepping;
  const res = applyMagneticSnap(raw, bitrateStops, bounds.minVideoKbps, bounds.maxVideoKbps, bypass);
  state.owner = 'bitrate';
  state.targetVideoKbps = Math.round(res.value);
  state.snappedBitrate = res.snapped;
  state.snappedSize = false;
  renderUI();
});

el.sizeNum.addEventListener('change', () => {
  const val = Number.parseFloat(el.sizeNum.value);
  if (Number.isFinite(val) && val > 0) {
    state.owner = 'size';
    state.targetSizeMB = val;
    state.snappedSize = false;
    state.snappedBitrate = false;
    renderUI();
  }
});

el.bitrateNum.addEventListener('change', () => {
  const val = Number.parseFloat(el.bitrateNum.value);
  if (Number.isFinite(val) && val > 0) {
    state.owner = 'bitrate';
    state.targetVideoKbps = Math.round(val);
    state.snappedBitrate = false;
    state.snappedSize = false;
    renderUI();
  }
});

el.codecSelect.addEventListener('change', () => renderUI());
el.scaleSelect.addEventListener('change', () => {
  state.targetShortEdge = Number.parseInt(el.scaleSelect.value, 10) || 0;
  renderUI();
});
el.fpsSelect.addEventListener('change', () => {
  state.targetFps = Number.parseInt(el.fpsSelect.value, 10) || 0;
  renderUI();
});
el.audioSelect.addEventListener('change', () => {
  state.audioKbps = Number.parseInt(el.audioSelect.value, 10) || 0;
  renderUI();
});

el.fileInput.addEventListener('change', () => {
  const file = el.fileInput.files?.[0];
  if (file) probeFile(file);
});

el.dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  el.dropZone.classList.add('is-dragover');
});
el.dropZone.addEventListener('dragleave', () => {
  el.dropZone.classList.remove('is-dragover');
});
el.dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  el.dropZone.classList.remove('is-dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    el.fileInput.files = dt.files;
    probeFile(file);
  }
});

el.cancelBtn.addEventListener('click', () => {
  if (state.activeConversion) {
    state.activeConversion.cancel();
  }
});

async function runCompression() {
  if (!state.file || !state.sourceInfo || !state.lastComputed || state.isConverting) return;

  const { bounds, targetBytes, vKbps } = state.lastComputed;
  const codec = el.codecSelect.value;
  const container = CODEC_CONTAINER[codec] || 'webm';
  const suggestedName = buildOutputFilename(state.sourceInfo.name, targetBytes, container);

  let fileHandle = null;
  let fileWriter = null;
  if ('showSaveFilePicker' in window) {
    try {
      const accept = container === 'mp4'
        ? { 'video/mp4': ['.mp4'] }
        : { 'video/webm': ['.webm'] };
      fileHandle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description: `${container.toUpperCase()} Video`, accept }],
      });
      fileWriter = await fileHandle.createWritable();
    } catch (err) {
      if (err?.name === 'AbortError') {
        el.status.textContent = 'Save canceled.';
        return;
      }
      // Fall back cleanly to BufferTarget if picker is blocked (e.g., restricted context)
      fileHandle = null;
      fileWriter = null;
    }
  }

  resetResult();
  setConvertingLock(true);
  el.progress.removeAttribute('value');
  el.status.textContent = 'Initializing WebCodecs conversion…';

  let input = null;
  let succeeded = false;
  try {
    input = new Input({
      source: new BlobSource(state.file),
      formats: ALL_FORMATS,
    });

    let target;
    let maxWrittenOffset = 0;
    if (fileWriter) {
      // Withhold close() from Mediabunny so abort/cancel never commits a truncated file.
      const proxyWritable = new WritableStream({
        async write(chunk) {
          await fileWriter.write({
            type: 'write',
            position: chunk.position,
            data: chunk.data,
          });
          const endOffset = chunk.position + chunk.data.byteLength;
          if (endOffset > maxWrittenOffset) maxWrittenOffset = endOffset;
        },
        close() {},
        abort() {},
      });
      target = new StreamTarget(proxyWritable, { chunked: true });
    } else {
      target = new BufferTarget();
    }

    const format = container === 'mp4'
      ? new Mp4OutputFormat({ fastStart: fileWriter ? false : 'in-memory' })
      : new WebMOutputFormat();
    const output = new Output({ format, target });

    const videoOptions = {
      codec,
      quality: new Quality({ bitrate: Math.max(1000, Math.round(vKbps * 1000)) }),
    };
    if (bounds.downscaled) {
      videoOptions.width = bounds.targetW;
      videoOptions.height = bounds.targetH;
      videoOptions.fit = 'fill';
    }
    if (state.targetFps > 0 && state.targetFps < state.sourceInfo.fps) {
      videoOptions.frameRate = bounds.fps;
    }

    const audioCodec = resolveAudioCodec(container);
    const audioOptions = audioCodec
      ? { codec: audioCodec, quality: new Quality({ bitrate: bounds.audioKbps * 1000 }) }
      : { discard: true };

    const conversion = await Conversion.init({
      input,
      output,
      video: videoOptions,
      audio: audioOptions,
    });

    if (!conversion.isValid) {
      const reasons = conversion.discardedTracks.map((t) => t.reason).join(', ') || 'unsupported tracks';
      throw new Error(`Cannot initialize conversion (${reasons}).`);
    }

    state.activeConversion = conversion;
    conversion.onProgress = (progress) => {
      const pct = Math.min(100, Math.max(0, progress * 100));
      el.progress.value = pct;
      el.status.textContent = `Compressing: ${pct.toFixed(1)}%`;
    };

    await conversion.execute();

    let actualBytes;
    if (fileWriter && fileHandle) {
      await fileWriter.close();
      fileWriter = null;
      const savedFile = await fileHandle.getFile().catch(() => null);
      actualBytes = savedFile ? savedFile.size : maxWrittenOffset;
      el.downloadLink.hidden = true;
    } else {
      const mime = container === 'mp4' ? 'video/mp4' : 'video/webm';
      const blob = new Blob([target.buffer], { type: mime });
      actualBytes = blob.size;
      state.objectUrl = URL.createObjectURL(blob);
      el.downloadLink.href = state.objectUrl;
      el.downloadLink.download = buildOutputFilename(state.sourceInfo.name, actualBytes, container);
      el.downloadLink.hidden = false;
    }

    succeeded = true;
    const savedPct = Math.round((1 - actualBytes / state.sourceInfo.sizeBytes) * 100);
    const overshootRatio = actualBytes / Math.max(1, targetBytes);
    el.resultSummary.textContent =
      `Output: ${formatSizeDual(actualBytes)} (${savedPct >= 0 ? `${savedPct}% smaller` : `${Math.abs(savedPct)}% larger`} vs. source; target was ${formatSizeDual(targetBytes)})`;
    el.retryTighterBtn.hidden = overshootRatio <= 1.1;
    el.resultPanel.hidden = false;
    el.progress.value = 100;
    el.status.textContent = fileHandle ? `Saved ${fileHandle.name}.` : 'Compression complete.';
  } catch (err) {
    el.progress.value = 0;
    if (err instanceof ConversionCanceledError) {
      el.status.textContent = 'Compression canceled.';
    } else {
      console.error(err);
      el.status.textContent = `Error: ${err.message}`;
    }
  } finally {
    state.activeConversion = null;
    if (!succeeded && fileWriter) {
      await fileWriter.abort().catch(() => {});
    }
    if (input) input.dispose();
    setConvertingLock(false);
  }
}

el.retryTighterBtn.addEventListener('click', () => {
  if (!state.lastComputed) return;
  state.owner = 'size';
  state.targetSizeMB = Math.max(state.lastComputed.bounds.minSizeMB, state.targetSizeMB * 0.8);
  state.snappedSize = false;
  state.snappedBitrate = false;
  renderUI();
  el.form.requestSubmit();
});

el.form.addEventListener('submit', (e) => {
  e.preventDefault();
  runCompression();
});

detectCapabilities();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./service-worker.js').catch(() => {});
  });
}
