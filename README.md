# 3DSoundViz VJ

A browser VJ tool built on WebGL (three.js): a **control room** for the VJ and a separate **output window** for the projector or external screen.

Live: https://vanmarkic.github.io/3DSoundViz/

## Use it

1. Open the site (Chrome or Edge recommended: they support screen selection and Web MIDI).
2. Pick an audio source in the top bar: mic/line-in, a browser tab or system audio (tick "share audio"), or an audio file. With no audio, everything follows the BPM clock.
3. **Output**: with a projector plugged in, click **Find screens**, pick the external screen, then **Open output**. Double-click the output window (or press F there) to go fullscreen. Without screen selection, open the output and drag it to the projector.
4. Build a look with the six layers, store it in a clip slot (Shift-click or Shift + key), recall it live.

## Features

- 6 layers, each with a generator, opacity, 8 blend modes, mute/solo, A/B group, transform (scale, rotate, position, mirror, invert), colour and speed.
- 23 generators: 16 GLSL shaders (tunnel, spectrum bars, oscilloscope, cells, noise flow, retro grid, Julia fractal, raymarched cubes, warp stars, metaballs…), 4 three.js 3D scenes (blocks, particles, wire terrain, ring stack), video/image media, webcam, text.
- Crossfader between groups A and B, master fader, blackout, freeze, beat-synced strobe.
- Master FX: feedback trails (zoom/rotate), kaleidoscope, pixelate, mirror, RGB split, glitch, hue shift, brightness/contrast/saturation, posterize, vignette, invert.
- Modulation on every parameter: audio level, bass, mid, high, beat pulse, 2 BPM-synced LFOs, random per beat.
- Tempo: tap, auto-BPM from audio onsets, ½ / ×2, resync.
- Per-layer FX: luma key (black = transparent), pixelate, RGB split, beat strobe.
- **Live GLSL** layer: write a fragment shader in the control room; it compiles as you type and keeps the last good version on errors.
- 16-slot clip bank with thumbnails, timed fades and launch quantized to the beat or bar.
- **Random look** (N) builds a scene on the off-air crossfader group; **Autopilot** (P) crossfades to a new look or a stored clip every 2–32 bars.
- MIDI learn for faders, buttons and clips (Web MIDI). Keyboard shortcuts (press `?`).
- Show save/load as JSON; state autosaves in the browser; dropped media is kept in IndexedDB.
- `.mov` and animated `.gif` import: files the browser cannot play (ProRes, HAP, Animation, HEVC…) are converted locally to silent H.264, 1920 px at most, with [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (its core is GPL-2.0-or-later, 32 MB, downloaded on first use).
- Undo / redo (Ctrl/Cmd + Z) for layers and FX; “Reset to default” per layer.
- Precise faders: drag moves from the current value (Shift = fine), click jumps, double-click resets, arrow keys and wheel nudge.
- Shortcut keys shown on the buttons (hide them from the ☰ menu); Edit and Perform modes.
- Installable as an app (PWA): own window, dock icon, works offline after the first visit.

## How the output works

The control room runs the audio analysis and modulation, resolves every parameter, and sends one small frame message per tick over a `BroadcastChannel`. The output window runs its own WebGL engine and renders that frame at full resolution, so the preview and the output show the same image. Media files are sent once as Blobs. When the control tab is hidden, a worker timer keeps the output fed.

## Develop

```bash
npm install
npm run dev        # http://localhost:5173 (output at /output.html)
npm run build      # static build in dist/
```

Code lives in `src/vj/`: `engine.ts` (render pipeline), `gen/` (generators), `audio.ts`, `clock.ts`, `state.ts`, `sync.ts`, `midi.ts`, `control/` (control room UI), `output/` (output window).

Deployment: pushing to `master` runs `.github/workflows/deploy.yml`, which builds and publishes `dist/` to GitHub Pages. The repository's Pages source must be set to **GitHub Actions** (Settings → Pages).

## macOS app

`electron/` wraps the same web build in a Mac app (universal: Apple Silicon and Intel, macOS 13+). On top of the web version:

- ProRes and other `.mov` files that Chromium cannot play are converted on import by AVFoundation (`native/macos/vjmedia.swift`) to H.264, or to HEVC with alpha when the file is transparent. What AVFoundation cannot read (HAP) goes through ffmpeg.wasm, like on the web.
- The output goes fullscreen by itself on a second screen, windows are never throttled in the background, and the display does not sleep.

```sh
npm install
npm run app       # run it from source (no .mov helper unless tools/macos/build-helper.sh was run)
npm run app:mac   # build release/3DSoundViz-*.dmg, needs a Mac with the Xcode command line tools
```

Every pull request builds the `.dmg` on GitHub Actions (workflow "macOS app", artifact `3DSoundViz-macOS`). The app is signed ad hoc, not notarized: on first launch macOS blocks it, then System Settings → Privacy & Security → Open Anyway.
