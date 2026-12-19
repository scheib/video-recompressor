/**
 * Pure adaptive scale, clean-number snapping, and quality guardrail math.
 * Zero DOM dependencies so it runs identically in browsers and Node tests.
 */

export const DEC_MB = 1_000_000;
export const BIN_MIB = 1_048_576;

export const CONTAINER_OVERHEAD = {
  webm: 0.03,
  mp4: 0.02,
};

export const CODEC_CONTAINER = {
  vp9: 'webm',
  vp8: 'webm',
  avc: 'mp4',
};

export const CODEC_FACTOR = {
  vp9: 1.0,
  vp8: 1.35,
  avc: 1.25,
};

export const CODEC_HARD_MIN_KBPS = {
  vp9: 64,
  vp8: 80,
  avc: 100,
};

export const SIZE_MANTISSAS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8];
export const BITRATE_MANTISSAS = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5, 8];
export const PREFERRED_TARGET_MB = [
  0.25, 0.5, 1, 2, 5, 10, 15, 20, 25, 50, 100, 200, 250, 500,
];
export const SHORT_EDGE_LADDER = [1440, 1080, 720, 540, 480, 360];

const MAGNETIC_RADIUS = 18; // Out of 1000 slider steps (1.8% of track)

function ensureEven(value) {
  const rounded = Math.round(value);
  const even = rounded % 2 === 0 ? rounded : rounded - 1;
  return Math.max(2, even);
}

/**
 * Returns valid downscale short-edge targets strictly smaller than the source.
 */
export function getShortEdgeLadder(srcWidth, srcHeight) {
  const shortEdge = Math.min(srcWidth || 0, srcHeight || 0);
  if (shortEdge <= 0) return [];
  return SHORT_EDGE_LADDER.filter((edge) => edge < shortEdge);
}

/**
 * Computes even-aligned output dimensions from a target short-edge size.
 */
export function computeTargetDimensions(srcWidth, srcHeight, targetShortEdge = 0) {
  const w = Math.max(2, srcWidth || 2);
  const h = Math.max(2, srcHeight || 2);
  const shortEdge = Math.min(w, h);
  if (!targetShortEdge || targetShortEdge >= shortEdge) {
    return {
      width: ensureEven(w),
      height: ensureEven(h),
      shortEdge: ensureEven(shortEdge),
      downscaled: false,
    };
  }
  const scale = targetShortEdge / shortEdge;
  return {
    width: ensureEven(w * scale),
    height: ensureEven(h * scale),
    shortEdge: ensureEven(targetShortEdge),
    downscaled: true,
  };
}

/**
 * Clamps source/target frame rate safely into [1, 240] fps.
 */
export function resolveEffectiveFps(srcFps, targetFps = 0) {
  const base = Number.isFinite(srcFps) && srcFps > 0
    ? Math.min(240, Math.max(1, srcFps))
    : 30;
  if (targetFps && targetFps > 0 && targetFps < base) {
    return Math.max(1, targetFps);
  }
  return base;
}

/**
 * Sublinear frame-rate weighting relative to 30 fps so 60 fps is not over-clamped.
 */
export function frameRateWeight(fps) {
  return Math.pow(Math.max(1, fps) / 30, 0.6);
}

/**
 * Picks a reasonable initial audio bitrate based on source duration/size and codec.
 */
export function pickDefaultAudioKbps(src, codec = 'vp9', canEncodeAac = true) {
  if (!src?.hasAudio) return 0;
  const dur = Math.max(1, src.durationSec || 1);
  const sourceTotalKbps = ((src.sizeBytes || 0) * 8) / (dur * 1000);
  const container = CODEC_CONTAINER[codec] || 'webm';
  const roughTarget = sourceTotalKbps * 0.3;

  if (container === 'mp4' && canEncodeAac) {
    return roughTarget >= 900 ? 128 : 96;
  }
  if (roughTarget >= 1000) return 128;
  if (roughTarget >= 450) return 96;
  return 64;
}

/**
 * Computes estimated output bytes from video and audio bitrates (monotonic bijection).
 */
export function bytesFromVideoKbps(videoKbps, audioKbps, durationSec, container = 'webm') {
  const overhead = CONTAINER_OVERHEAD[container] ?? CONTAINER_OVERHEAD.webm;
  const dur = Math.max(0.5, durationSec || 1);
  const totalKbps = Math.max(0, videoKbps) + Math.max(0, audioKbps);
  return ((totalKbps * 1000 * dur) / 8) * (1 + overhead);
}

/**
 * Inverse of bytesFromVideoKbps for a fixed orthogonal audio bitrate.
 */
export function videoKbpsFromBytes(bytes, audioKbps, durationSec, container = 'webm') {
  const overhead = CONTAINER_OVERHEAD[container] ?? CONTAINER_OVERHEAD.webm;
  const dur = Math.max(0.5, durationSec || 1);
  const totalKbps = (Math.max(0, bytes) * 8) / (dur * (1 + overhead) * 1000);
  return totalKbps - Math.max(0, audioKbps);
}

/**
 * Computes VP9-equivalent bits-per-pixel using sublinear FPS weighting.
 */
export function computeEffectiveBpp(videoKbps, width, height, fps, codec = 'vp9') {
  const factor = CODEC_FACTOR[codec] || 1.0;
  const denom = Math.max(1, width * height * 30 * frameRateWeight(fps) * factor);
  return (Math.max(0, videoKbps) * 1000) / denom;
}

/**
 * Computes adaptive slider bounds and guardrails for the active source & options.
 */
export function computeModelBounds(src, opts = {}) {
  const codec = opts.codec || 'vp9';
  const container = CODEC_CONTAINER[codec] || 'webm';
  const factor = CODEC_FACTOR[codec] || 1.0;
  const dur = Math.max(0.5, src.durationSec || 1);
  const dims = computeTargetDimensions(src.width, src.height, opts.targetShortEdge || 0);
  const fps = resolveEffectiveFps(src.fps, opts.targetFps || 0);
  const audioKbps = src.hasAudio ? Math.max(0, opts.audioKbps ?? 0) : 0;

  const bppHardMinKbps =
    (dims.width * dims.height * 30 * frameRateWeight(fps) * 0.005 * factor) / 1000;
  const minVideoKbps = Math.max(
    CODEC_HARD_MIN_KBPS[codec] || 64,
    Math.round(bppHardMinKbps),
  );
  const minSizeBytes = Math.ceil(
    bytesFromVideoKbps(minVideoKbps, audioKbps, dur, container),
  );

  const sourceBytes = Math.max(10_000, src.sizeBytes || 10_000);
  const maxSizeCapBytes = Math.round(sourceBytes * 0.95);
  const rawMaxVideoKbps = Math.floor(
    videoKbpsFromBytes(maxSizeCapBytes, audioKbps, dur, container),
  );

  const alreadyTight =
    minSizeBytes >= maxSizeCapBytes || rawMaxVideoKbps <= minVideoKbps;
  const maxVideoKbps = Math.min(
    50_000,
    Math.max(Math.round(minVideoKbps * 1.25), rawMaxVideoKbps),
  );
  const maxSizeBytes = alreadyTight
    ? Math.max(Math.round(minSizeBytes * 1.25), sourceBytes)
    : maxSizeCapBytes;

  return {
    codec,
    container,
    factor,
    dur,
    targetW: dims.width,
    targetH: dims.height,
    shortEdge: dims.shortEdge,
    downscaled: dims.downscaled,
    fps,
    audioKbps,
    sourceBytes,
    minVideoKbps,
    maxVideoKbps,
    minSizeBytes,
    maxSizeBytes,
    minSizeMB: minSizeBytes / DEC_MB,
    maxSizeMB: maxSizeBytes / DEC_MB,
    alreadyTight,
  };
}

/**
 * Generates clean Renard-style stops within [minVal, maxVal].
 */
export function generateCleanStops(minVal, maxVal, mantissas, minExp, maxExp) {
  const stops = [];
  if (!(maxVal > minVal)) return stops;
  for (let exp = minExp; exp <= maxExp; exp++) {
    const scale = Math.pow(10, exp);
    for (const m of mantissas) {
      const value = Number((m * scale).toPrecision(6));
      if (value >= minVal * 0.999 && value <= maxVal * 1.001) {
        stops.push(value);
      }
    }
  }
  return stops;
}

/**
 * Maps a slider position [0, 1000] logarithmically onto [minVal, maxVal].
 */
export function posToVal(pos, minVal, maxVal) {
  if (!(maxVal > minVal) || minVal <= 0) return minVal;
  const t = Math.min(1, Math.max(0, pos / 1000));
  return minVal * Math.pow(maxVal / minVal, t);
}

/**
 * Maps a value in [minVal, maxVal] logarithmically onto [0, 1000].
 */
export function valToPos(val, minVal, maxVal) {
  if (!(maxVal > minVal) || minVal <= 0 || val <= minVal) return 0;
  if (val >= maxVal) return 1000;
  return (1000 * Math.log(val / minVal)) / Math.log(maxVal / minVal);
}

function roundSig(val, digits) {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Number(val.toPrecision(digits));
}

/**
 * Applies pointer-only magnetic snapping onto clean stops in log space.
 */
export function applyMagneticSnap(rawVal, stops, minVal, maxVal, bypass = false) {
  if (bypass || !stops.length || !(maxVal > minVal)) {
    return { value: roundSig(rawVal, 3), snapped: false };
  }
  let best = stops[0];
  let bestDist = Infinity;
  const rawPos = valToPos(rawVal, minVal, maxVal);
  for (const stop of stops) {
    const dist = Math.abs(valToPos(stop, minVal, maxVal) - rawPos);
    if (dist < bestDist) {
      bestDist = dist;
      best = stop;
    }
  }
  if (bestDist <= MAGNETIC_RADIUS) {
    return { value: best, snapped: true };
  }
  return { value: roundSig(rawVal, 2), snapped: false };
}

/**
 * Chooses a sensible default target size (~28% of source, raised to >= 0.020 BPP when room exists).
 */
export function pickAdaptiveDefault(src, bounds, sizeStops) {
  const targetShareMB = (bounds.sourceBytes * 0.28) / DEC_MB;
  const minComfortVideoKbps =
    (bounds.targetW * bounds.targetH * 30 * frameRateWeight(bounds.fps) * 0.02 * bounds.factor) /
    1000;
  const comfortBytes = bytesFromVideoKbps(
    minComfortVideoKbps,
    bounds.audioKbps,
    bounds.dur,
    bounds.container,
  );
  const desiredMB = Math.min(
    bounds.maxSizeMB * 0.92,
    Math.max(targetShareMB, comfortBytes / DEC_MB),
  );

  if (!sizeStops.length) {
    return Math.min(bounds.maxSizeMB, Math.max(bounds.minSizeMB, desiredMB));
  }
  let best = sizeStops[0];
  let bestDiff = Infinity;
  for (const stop of sizeStops) {
    const diff = Math.abs(Math.log(stop) - Math.log(desiredMB));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = stop;
    }
  }
  return best;
}

/**
 * Selects up to 6 well-spaced, strictly viable quick-target size chips in decimal MB.
 */
export function pickQuickChips(bounds, sizeStops) {
  const maxAllowed = bounds.maxSizeMB * 0.94;
  const preferred = PREFERRED_TARGET_MB.filter(
    (v) => v >= bounds.minSizeMB * 0.999 && v <= maxAllowed,
  );
  const pool = preferred.length >= 3
    ? preferred
    : sizeStops.filter((v) => v <= maxAllowed);
  if (pool.length <= 6) return pool;

  const picked = [];
  const step = (pool.length - 1) / 5;
  for (let i = 0; i < 6; i++) {
    const v = pool[Math.round(i * step)];
    if (!picked.includes(v)) picked.push(v);
  }
  return picked;
}

/**
 * Evaluates visual quality headroom and builds a 1-click rescue action when tight.
 */
export function classifyQuality(effBpp, bounds, src, opts = {}) {
  const ladder = getShortEdgeLadder(src.width, src.height);
  const nextDown = ladder.find((edge) => edge < bounds.shortEdge) ?? null;
  const minAudioForCodec = bounds.container === 'mp4' && opts.canEncodeAac ? 96 : 64;

  let rescue = null;
  if (nextDown) {
    rescue = { type: 'scale', shortEdge: nextDown, label: `Downscale to ${nextDown}p` };
  } else if (bounds.fps > 30) {
    rescue = { type: 'fps', fps: 30, label: 'Reduce to 30 fps' };
  } else if (src.hasAudio && bounds.audioKbps > minAudioForCodec) {
    rescue = {
      type: 'audio',
      audioKbps: minAudioForCodec,
      label: `Lower audio to ${minAudioForCodec} kbps`,
    };
  } else if (src.hasAudio && bounds.audioKbps > 0) {
    rescue = { type: 'audio', audioKbps: 0, label: 'Mute audio track' };
  }

  if (bounds.alreadyTight) {
    return {
      level: 'risk',
      icon: '⚠️',
      text: `Already near minimum viable bitrate at ${bounds.shortEdge}p (${bounds.minVideoKbps} kbps video floor, ${formatSizeDual(bounds.minSizeBytes)}).`,
      rescue,
    };
  }
  if (effBpp >= 0.055) {
    return {
      level: 'ok',
      icon: '✅',
      text: `High quality (${effBpp.toFixed(3)} BPP eq.) with strong motion headroom.`,
      rescue: null,
    };
  }
  if (effBpp >= 0.025) {
    return {
      level: 'ok',
      icon: '✅',
      text: `Balanced quality (${effBpp.toFixed(3)} BPP eq.) with efficient compression.`,
      rescue: null,
    };
  }
  if (effBpp >= 0.012) {
    return {
      level: 'info',
      icon: 'ℹ️',
      text: `Noticeable compression (${effBpp.toFixed(3)} BPP eq.) — fine for screen demos, softer on fast motion.`,
      rescue: nextDown ? { type: 'scale', shortEdge: nextDown, label: `Try ${nextDown}p` } : null,
    };
  }
  return {
    level: 'warn',
    icon: '⚠️',
    text: `Tight limit (${effBpp.toFixed(3)} BPP eq.) — single-pass WebCodecs may soften or overshoot at ${bounds.shortEdge}p.`,
    rescue,
  };
}

function formatCleanDec(val) {
  if (val >= 100) return String(Math.round(val));
  return String(Number(val.toFixed(1)));
}

/**
 * Formats a decimal MB number cleanly for chips and axis labels (e.g. 500 KB, 20 MB, 1.5 GB).
 */
export function formatSizePrimary(mbVal) {
  if (mbVal < 1) {
    return `${Math.round(mbVal * 1000)} KB`;
  }
  if (mbVal >= 1000) {
    return `${Number((mbVal / 1000).toFixed(2))} GB`;
  }
  return `${formatCleanDec(mbVal)} MB`;
}

/**
 * Formats a byte count showing both Decimal MB and Binary MiB (e.g. "20 MB (19.1 MiB)").
 */
export function formatSizeDual(bytes) {
  const safeBytes = Math.max(0, bytes || 0);
  if (safeBytes < DEC_MB) {
    const kb = Math.round(safeBytes / 1000);
    const kib = Math.round(safeBytes / 1024);
    return `${kb} KB (${kib} KiB)`;
  }
  if (safeBytes >= 1_000_000_000) {
    const gb = Number((safeBytes / 1_000_000_000).toFixed(2));
    const gib = Number((safeBytes / 1_073_741_824).toFixed(2));
    return `${gb} GB (${gib} GiB)`;
  }
  const mb = formatCleanDec(safeBytes / DEC_MB);
  const mib = formatCleanDec(safeBytes / BIN_MIB);
  return `${mb} MB (${mib} MiB)`;
}

/**
 * Formats kbps cleanly as kbps or Mbps.
 */
export function formatBitrate(kbps) {
  if (kbps >= 1000) {
    return `${Number((kbps / 1000).toFixed(2))} Mbps`;
  }
  return `${Math.round(kbps)} kbps`;
}

/**
 * Builds a descriptive output filename from the source filename, size, and container extension.
 */
export function buildOutputFilename(originalName, bytes, ext = 'webm') {
  const cleanExt = ext.replace(/^\./, '').toLowerCase() || 'webm';
  const rawBase = (originalName || 'recompressed')
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'video';
  const sizeTag = bytes >= DEC_MB
    ? `${formatCleanDec(bytes / DEC_MB)}mb`
    : `${Math.max(1, Math.round(bytes / 1000))}kb`;
  return `${rawBase}-${sizeTag}.${cleanExt}`;
}
