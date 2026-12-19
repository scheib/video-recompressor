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
  WebMOutputFormat,
  canEncodeAudio,
  canEncodeVideo,
} from 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';

import {
  CODEC_CONTAINER,
  buildOutputFilename,
  formatBitrate,
  formatSizeDual,
} from './recompress-math.js';

const el = {
  form: document.getElementById('recompressForm'),
  dropZone: document.getElementById('dropZone'),
  fileInput: document.getElementById('fileInput'),
  fileMeta: document.getElementById('fileMeta'),
  optionsFieldset: document.getElementById('optionsFieldset'),
  codecSelect: document.getElementById('codecSelect'),
  bitrateInput: document.getElementById('bitrateInput'),
  startBtn: document.getElementById('startBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
  progress: document.getElementById('progress'),
  status: document.getElementById('status'),
  resultPanel: document.getElementById('resultPanel'),
  resultSummary: document.getElementById('resultSummary'),
  downloadLink: document.getElementById('downloadLink'),
};

const state = {
  probeId: 0,
  file: null,
  sourceInfo: null,
  codecSupport: { vp9: true, avc: true, vp8: true },
  audioSupport: { aac: true, opus: true },
  activeConversion: null,
  isConverting: false,
  objectUrl: null,
};

function formatDuration(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`;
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
  el.resultPanel.hidden = true;
  el.resultSummary.textContent = '';
}

function setConvertingLock(locked) {
  state.isConverting = locked;
  el.fileInput.disabled = locked;
  el.codecSelect.disabled = locked;
  el.bitrateInput.disabled = locked;
  el.startBtn.disabled = locked || !state.sourceInfo;
  el.cancelBtn.hidden = !locked;
}

async function detectCapabilities() {
  if (!('VideoEncoder' in globalThis)) {
    state.codecSupport = { vp9: false, avc: false, vp8: false };
    state.audioSupport = { aac: false, opus: false };
    el.fileMeta.textContent = 'WebCodecs VideoEncoder is not supported in this browser.';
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
}

async function probeFile(file) {
  const myProbeId = ++state.probeId;
  state.file = file;
  state.sourceInfo = null;
  el.startBtn.disabled = true;
  resetResult();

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
    el.startBtn.disabled = false;
  } catch (err) {
    if (myProbeId !== state.probeId) return;
    console.error(err);
    el.progress.value = 0;
    el.fileMeta.textContent = `Could not inspect file: ${err.message}`;
    el.status.textContent = 'Select a supported MP4, MOV, WebM, or MKV file.';
  } finally {
    if (input) input.dispose();
  }
}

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

el.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.file || !state.sourceInfo || state.isConverting) return;

  resetResult();
  setConvertingLock(true);
  el.progress.removeAttribute('value');
  el.status.textContent = 'Initializing WebCodecs conversion…';

  const codec = el.codecSelect.value;
  const container = CODEC_CONTAINER[codec] || 'webm';
  const kbps = Math.max(64, Math.round(Number(el.bitrateInput.value) || 250));

  let input = null;
  try {
    input = new Input({
      source: new BlobSource(state.file),
      formats: ALL_FORMATS,
    });
    const format = container === 'mp4'
      ? new Mp4OutputFormat({ fastStart: 'in-memory' })
      : new WebMOutputFormat();
    const target = new BufferTarget();
    const output = new Output({ format, target });

    const audioCodec = container === 'mp4' && state.audioSupport.aac ? 'aac' : 'opus';
    const audioOpts = state.sourceInfo.hasAudio && state.audioSupport[audioCodec]
      ? { codec: audioCodec, quality: new Quality({ bitrate: 128_000 }) }
      : { discard: true };

    const conversion = await Conversion.init({
      input,
      output,
      video: {
        codec,
        quality: new Quality({ bitrate: Math.round(kbps * 1000) }),
      },
      audio: audioOpts,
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

    const mime = container === 'mp4' ? 'video/mp4' : 'video/webm';
    const blob = new Blob([target.buffer], { type: mime });
    state.objectUrl = URL.createObjectURL(blob);

    el.downloadLink.href = state.objectUrl;
    el.downloadLink.download = buildOutputFilename(state.sourceInfo.name, blob.size, container);
    el.downloadLink.hidden = false;
    el.resultSummary.textContent = `Compressed output: ${formatSizeDual(blob.size)}`;
    el.resultPanel.hidden = false;
    el.progress.value = 100;
    el.status.textContent = 'Compression complete.';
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
    if (input) input.dispose();
    setConvertingLock(false);
  }
});

detectCapabilities();
