https://scheib.github.io/video-recompressor/

# video-recompressor

Recompress video **locally** in your browser using [WebCodecs](https://developer.chrome.com/docs/web-platform/best-practices/webcodecs) and [Mediabunny](https://mediabunny.dev). Files are processed entirely on-device and never uploaded.

## Features

- **Complementary logarithmic sliders:** Adjust **Target Output Size** or **Video Bitrate** on adaptive log scales calibrated to each uploaded video's duration, resolution, frame rate, and audio track.
- **Clean-number snapping & dual units:** Pointer drags magnetically snap to clean stops (`10 MB`, `20 MB`, `500 kbps`, `1 Mbps`, etc.; hold `Shift` or use keyboard arrows / numeric inputs for exact values) and display both Decimal MB (matching upload limits) and Binary MiB.
- **Quality guardrails & rescue options:** Floors block broken low-BPP encodes, caps prevent inflating beyond 95% of source size, and tight targets offer 1-click resolution downscaling, `30 fps` reduction, or audio adjustment.
- **WebM & MP4 output:** Encodes WebM (`VP9` / `VP8` with Opus audio) and MP4 (`H.264 / AVC` with AAC or Opus audio, subject to browser WebCodecs support), using direct disk streaming (`showSaveFilePicker`) when available or in-memory export otherwise.
- **Installable PWA:** Includes a web app manifest, maskable/standard icons, and a minimal service worker that caches the app shell and pinned Mediabunny `1.66.8` bundle for offline use while keeping the app functional without a service worker.

## Local Development & Testing

Serve the directory over HTTP/HTTPS (for example `python3 -m http.server`) and run unit tests with Node:

```sh
node --test recompress-math.test.js
```

> **Maintainer note:** `service-worker.js` serves cached app-shell files cache-first; bump `CACHE_NAME` whenever shipping updates to `index.html`, `styles.css`, `app.js`, or `recompress-math.js`.
