import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEC_MB,
  SIZE_MANTISSAS,
  BITRATE_MANTISSAS,
  applyMagneticSnap,
  buildOutputFilename,
  bytesFromVideoKbps,
  classifyQuality,
  computeEffectiveBpp,
  computeModelBounds,
  computeTargetDimensions,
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

const SCENARIOS = {
  clip78_1m: {
    sizeBytes: 78 * DEC_MB,
    durationSec: 60,
    width: 1920,
    height: 1080,
    fps: 30,
    hasAudio: true,
  },
  clip78_3m: {
    sizeBytes: 78 * DEC_MB,
    durationSec: 180,
    width: 1920,
    height: 1080,
    fps: 30,
    hasAudio: true,
  },
  clip78_15s_4k60: {
    sizeBytes: 78 * DEC_MB,
    durationSec: 15,
    width: 3840,
    height: 2160,
    fps: 60,
    hasAudio: true,
  },
  clip78_30m: {
    sizeBytes: 78 * DEC_MB,
    durationSec: 1800,
    width: 1920,
    height: 1080,
    fps: 30,
    hasAudio: true,
  },
  clip3_10s: {
    sizeBytes: 3 * DEC_MB,
    durationSec: 10,
    width: 1280,
    height: 720,
    fps: 30,
    hasAudio: true,
  },
  clip500_5m: {
    sizeBytes: 500 * DEC_MB,
    durationSec: 300,
    width: 3840,
    height: 2160,
    fps: 30,
    hasAudio: true,
  },
  clip78_silent: {
    sizeBytes: 78 * DEC_MB,
    durationSec: 60,
    width: 1920,
    height: 1080,
    fps: 30,
    hasAudio: false,
  },
  portrait_1080x1920: {
    sizeBytes: 60 * DEC_MB,
    durationSec: 45,
    width: 1080,
    height: 1920,
    fps: 30,
    hasAudio: true,
  },
  sub480p: {
    sizeBytes: 12 * DEC_MB,
    durationSec: 40,
    width: 640,
    height: 400,
    fps: 24,
    hasAudio: false,
  },
};

// Verifies that the primary 78 MB / 1 min 1080p30 case spans 10 MB and 20 MB cleanly and defaults to 20 MB.
test('78 MB 1 min 1080p30 clip includes 10 MB and 20 MB stops and defaults to 20 MB', () => {
  const src = SCENARIOS.clip78_1m;
  const audioKbps = pickDefaultAudioKbps(src, 'vp9', true);
  assert.equal(audioKbps, 128);

  const bounds = computeModelBounds(src, { codec: 'vp9', audioKbps });
  assert.equal(bounds.alreadyTight, false);
  assert.ok(bounds.minSizeMB < 10 && bounds.maxSizeMB > 70);

  const stops = generateCleanStops(bounds.minSizeMB, bounds.maxSizeMB, SIZE_MANTISSAS, -2, 4);
  assert.ok(stops.includes(10) && stops.includes(20));

  const chips = pickQuickChips(bounds, stops);
  assert.ok(chips.includes(10) && chips.includes(20));

  const def = pickAdaptiveDefault(src, bounds, stops);
  assert.equal(def, 20);
});

// Verifies that targeting 10 MB on a 3-min 78 MB 1080p30 video warns at native 1080p and unlocks clean headroom at 720p.
test('78 MB 3 min 1080p30 warns at 10 MB native and offers 720p downscale rescue', () => {
  const src = SCENARIOS.clip78_3m;
  const bounds1080 = computeModelBounds(src, { codec: 'vp9', audioKbps: 128 });
  const vKbps = videoKbpsFromBytes(10 * DEC_MB, 128, src.durationSec, 'webm');
  const bpp1080 = computeEffectiveBpp(vKbps, bounds1080.targetW, bounds1080.targetH, bounds1080.fps, 'vp9');
  const verdict1080 = classifyQuality(bpp1080, bounds1080, src, { canEncodeAac: true });

  assert.equal(verdict1080.level, 'warn');
  assert.deepEqual(verdict1080.rescue, { type: 'scale', shortEdge: 720, label: 'Downscale to 720p' });

  const bounds720 = computeModelBounds(src, { codec: 'vp9', audioKbps: 128, targetShortEdge: 720 });
  assert.equal(bounds720.targetW, 1280);
  assert.equal(bounds720.targetH, 720);
  const bpp720 = computeEffectiveBpp(vKbps, bounds720.targetW, bounds720.targetH, bounds720.fps, 'vp9');
  assert.ok(bpp720 > bpp1080 * 2, '720p more than doubles BPP headroom');

  // Stepping down one more rung (540p) or lowering audio to 64 kbps comfortably clears 0.012 BPP
  const bounds540 = computeModelBounds(src, { codec: 'vp9', audioKbps: 128, targetShortEdge: 540 });
  const bpp540 = computeEffectiveBpp(vKbps, bounds540.targetW, bounds540.targetH, bounds540.fps, 'vp9');
  assert.ok(bpp540 >= 0.012);
});

// Verifies exact bijection between bytes and video bitrate across all containers and codecs.
test('Size <-> Video Bitrate is a strict monotonic bijection for fixed audio', () => {
  for (const codec of ['vp9', 'vp8', 'avc']) {
    const container = codec === 'avc' ? 'mp4' : 'webm';
    for (const audioKbps of [0, 64, 96, 128]) {
      let prevBytes = 0;
      for (const vKbps of [150, 350, 800, 1500, 3000]) {
        const bytes = bytesFromVideoKbps(vKbps, audioKbps, 90, container);
        assert.ok(bytes > prevBytes, 'Output bytes must increase strictly with bitrate');
        prevBytes = bytes;
        const roundTrip = videoKbpsFromBytes(bytes, audioKbps, 90, container);
        assert.ok(Math.abs(roundTrip - vKbps) < 1e-6);
      }
    }
  }
});

// Verifies adaptive bounds never invert or collapse on tiny, huge, silent, 4K60, portrait, or already-tight clips.
test('All clip extremes produce valid non-inverted log bounds and adaptive chips', () => {
  for (const [name, src] of Object.entries(SCENARIOS)) {
    const audioKbps = pickDefaultAudioKbps(src, 'vp9', true);
    const bounds = computeModelBounds(src, { codec: 'vp9', audioKbps });
    assert.ok(Number.isFinite(bounds.minSizeMB) && Number.isFinite(bounds.maxSizeMB), name);
    assert.ok(bounds.minSizeMB < bounds.maxSizeMB, `${name} inverted size bounds`);
    assert.ok(bounds.minVideoKbps < bounds.maxVideoKbps, `${name} inverted bitrate bounds`);

    const sizeStops = generateCleanStops(bounds.minSizeMB, bounds.maxSizeMB, SIZE_MANTISSAS, -2, 4);
    const brStops = generateCleanStops(bounds.minVideoKbps, bounds.maxVideoKbps, BITRATE_MANTISSAS, 1, 5);
    if (!bounds.alreadyTight) {
      assert.ok(sizeStops.length >= 2, `${name} missing size stops`);
      assert.ok(brStops.length >= 2, `${name} missing bitrate stops`);
    }
    const def = pickAdaptiveDefault(src, bounds, sizeStops);
    assert.ok(def >= bounds.minSizeMB * 0.999 && def <= bounds.maxSizeMB * 1.001, `${name} default in bounds`);
  }

  // Already-tight 30 min 78 MB 1080p clip flags alreadyTight and handles sparse stops cleanly
  const tight = computeModelBounds(SCENARIOS.clip78_30m, { codec: 'vp9', audioKbps: 64 });
  assert.equal(tight.alreadyTight, true);
  assert.ok(tight.maxSizeMB > tight.minSizeMB);
  const tightSnap = applyMagneticSnap(tight.minVideoKbps + 10, [], tight.minVideoKbps, tight.maxVideoKbps, false);
  assert.equal(tightSnap.snapped, false);
  assert.ok(Number.isFinite(tightSnap.value));

  // Tiny 3 MB clip never suggests 10 MB or 20 MB chips
  const smallBounds = computeModelBounds(SCENARIOS.clip3_10s, { codec: 'vp9', audioKbps: 96 });
  const smallStops = generateCleanStops(smallBounds.minSizeMB, smallBounds.maxSizeMB, SIZE_MANTISSAS, -2, 4);
  const smallChips = pickQuickChips(smallBounds, smallStops);
  assert.ok(smallChips.every((mb) => mb < 3));
  assert.ok(!smallChips.includes(10) && !smallChips.includes(20));
});

// Verifies dynamic short-edge downscale ladder works for portrait, 4K, and sub-480p videos with even pixel rounding.
test('Portrait, 4K, and sub-480p downscale ladders produce valid even dimensions', () => {
  assert.deepEqual(getShortEdgeLadder(1080, 1920), [720, 540, 480, 360]);
  const portrait720 = computeTargetDimensions(1080, 1920, 720);
  assert.equal(portrait720.width, 720);
  assert.equal(portrait720.height, 1280);
  assert.equal(portrait720.downscaled, true);

  assert.deepEqual(getShortEdgeLadder(3840, 2160), [1440, 1080, 720, 540, 480, 360]);
  assert.deepEqual(getShortEdgeLadder(640, 400), [360]);

  const oddAspect = computeTargetDimensions(1920, 1080, 540);
  assert.equal(oddAspect.width % 2, 0);
  assert.equal(oddAspect.height % 2, 0);
});

// Verifies sublinear FPS weighting and 60 -> 30 fps rescue fallback when no lower resolution is selected.
test('Sublinear FPS weighting avoids over-clamping 60 fps and offers 30 fps rescue when downscaling is exhausted', () => {
  const b30 = computeModelBounds({ ...SCENARIOS.clip78_15s_4k60, fps: 30 }, { codec: 'avc', audioKbps: 128 });
  const b60 = computeModelBounds(SCENARIOS.clip78_15s_4k60, { codec: 'avc', audioKbps: 128 });
  assert.ok(b60.minVideoKbps > b30.minVideoKbps);
  assert.ok(b60.minVideoKbps < b30.minVideoKbps * 1.7, 'Should scale sublinearly, not 2x');

  const tiny60 = { sizeBytes: 10 * DEC_MB, durationSec: 60, width: 640, height: 360, fps: 60, hasAudio: false };
  const bTiny60 = computeModelBounds(tiny60, { codec: 'vp9', audioKbps: 0 });
  const verdict = classifyQuality(0.008, bTiny60, tiny60, {});
  assert.deepEqual(verdict.rescue, { type: 'fps', fps: 30, label: 'Reduce to 30 fps' });
});

// Verifies log-scale round-tripping and magnetic snapping with bypass support.
test('Log-scale mapping and magnetic snapping snap near clean stops and bypass cleanly', () => {
  const pos20 = valToPos(20, 2, 74);
  const back20 = posToVal(pos20, 2, 74);
  assert.ok(Math.abs(back20 - 20) < 1e-6);

  const stops = [2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60];
  const near20 = posToVal(pos20 + 8, 2, 74);
  const snapped = applyMagneticSnap(near20, stops, 2, 74, false);
  assert.equal(snapped.snapped, true);
  assert.equal(snapped.value, 20);

  const bypassed = applyMagneticSnap(near20, stops, 2, 74, true);
  assert.equal(bypassed.snapped, false);
  assert.notEqual(bypassed.value, 20);
});

// Verifies dual Decimal MB + Binary MiB formatting, bitrate formatting, and filename sanitization.
test('Dual MB/MiB formatting, bitrate formatting, and output filename generation', () => {
  assert.equal(formatSizeDual(20 * DEC_MB), '20 MB (19.1 MiB)');
  assert.equal(formatSizeDual(500_000), '500 KB (488 KiB)');
  assert.equal(formatSizePrimary(0.5), '500 KB');
  assert.equal(formatSizePrimary(20), '20 MB');
  assert.equal(formatBitrate(2460), '2.46 Mbps');
  assert.equal(formatBitrate(450), '450 kbps');
  assert.equal(buildOutputFilename('My Clip (Final).mov', 20 * DEC_MB, 'mp4'), 'My-Clip-Final-20mb.mp4');
});
