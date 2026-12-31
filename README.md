# vector-ai

**vector-ai** is a free cross-platform app that turns logos and artwork into clean, editable vectors. Tracing runs locally: no image upload, account, or internet connection is needed unless you choose an AI-assisted feature.

![The original pixels on the left of the line, the vector on the right](docs/compare.webp)

## Features

- Traces PNG, JPG, WebP, BMP, GIF, TIFF and PSD images with automatic or adjustable settings.
- Compares the result with the original under a draggable divider.
- Edits points, colors, strokes, layers, shapes, text, and joins or cuts shapes.
- Adds text with locally available fonts, Arabic included, as vector shapes.
- Exports SVG, PDF, EPS, AI, DXF, EMF, PNG and JPG.
- Converts multiple images in a batch.
- Supports English and Arabic (RTL), light and dark themes, and saved tracing profiles.
- Optionally checks GitHub Releases for updates. It requests release metadata only; your images stay on your computer.
- Optionally uses a configured AI API for tracing suggestions, cleanup suggestions, and prompt-to-edit. AI is off unless enabled and configured.

![The points of a shape, ready to move](docs/points.webp)

Logos and artwork with clear colors give the best results. Photographs convert too, but soft gradients come out rougher.

## Optional AI API key

Open **Settings → AI**, choose Gemini (the default) or an OpenAI-compatible provider, and enter your API key. The key is stored only in this app's local browser profile (`localStorage`); it is not included in the repository or sent to GitHub. OpenAI-compatible providers also need their chat-completions endpoint.

Turn on **Auto-Tune with AI** to request tracing suggestions for new images. AI requests send a thumbnail no larger than 512 pixels to the provider you selected. The cleanup and prompt helpers send only the layer summary or prompt needed for that request. Requests are optional and time-limited. If no key is configured or a request fails, local tracing continues with its normal automatic settings. Review the provider's privacy and API-key policies before enabling AI.

## Install and run

- **Windows desktop:** Download and run `installer\vector-ai-Setup.exe`. It installs the self-contained desktop host and opens vector-ai in an Edge or Chrome app window. Windows 10 (version 1809 or later) or Windows 11, 64-bit, is required.
- **Windows PWA:** Open the HTTPS-hosted `wwwroot/` app in Edge or Chrome, then choose **Install vector-ai** from the browser menu. The PWA works offline after its first successful load.
- **macOS:** Open the HTTPS-hosted app in Chrome and choose **Install vector-ai** from the browser menu, or in Safari choose **File → Add to Dock**. After the first load, core tracing and editing work offline.
- **Android:** Open the HTTPS-hosted app in Chrome, then choose **Add to Home screen** (or **Install app**) from the menu. After the first load, core tracing and editing work offline.

To publish the browser app, deploy the contents of `wwwroot/` to any static HTTPS host. The app needs HTTPS (or localhost); do not open `index.html` directly as a `file://` URL. Browser image support depends on the browser; PSD import is handled locally by vector-ai. The Windows desktop host additionally decodes formats not supported by the browser. AI features and GitHub release checks require a network connection and are never cached by the PWA.

Windows may show a warning when opening the setup file because it is not digitally signed. Choose **More info**, then **Run anyway**.

## Build and test

You need the .NET 10 SDK and Node.js. The interface tests also need Edge, and building the Windows installer needs Inno Setup 6.

```sh
node --test
dotnet publish -c Release --self-contained false -o dist
powershell -ExecutionPolicy Bypass -File installer\build.ps1
```

The last command makes `installer\vector-ai-Setup.exe`. No JavaScript or npm packages are used.

To build downloadable Windows and Android artifacts, push a version tag such as `v1.2.0`:

```sh
git tag v1.2.0
git push origin v1.2.0
```

The Release workflow currently builds and attaches the Windows installer `vector-ai-Setup.exe` and Android APK `vector-ai.apk` only; `.github/workflows/release.yml` has no native macOS build job. macOS is available as a PWA, as described in [Install and run](#install-and-run). The Android APK is a debug build for direct installation. To rerun the workflow manually, use **Actions → Release → Run workflow** and enter an existing `v*` tag.

## Code layout

| File | Purpose |
| --- | --- |
| `wwwroot/engine.js` | Local vector engine: color segmentation and shared-boundary Bezier shapes |
| `wwwroot/refine.js`, `worker.js` | High-accuracy tracing and worker pool |
| `wwwroot/ai.js` | Optional AI provider requests and strict output validation |
| `wwwroot/canvas.js`, `sw.js`, `manifest.webmanifest` | Browser canvas/download fallbacks and PWA support |
| `wwwroot/export.js` | SVG, PDF, EPS, AI, DXF and EMF writers |
| `wwwroot/edit.js`, `geometry.js` | Editable drawing tools, selection, undo, pen, shapes, points and booleans |
| `wwwroot/app.js`, `ui.js`, `text.js` | App state, interface, and English/Arabic labels |
| `wwwroot/upload.js`, `sound.js`, `psd.js` | File drop zone, sounds, and PSD reading |
| `Program.cs` | Windows host, image decoding, text outlines, and opening saved exports |

## Rights

Copyright © 2026 Gainopia. All rights reserved. See [LICENSE](LICENSE) for the terms governing Gainopia's code.

Parts by others, under the MIT License: icons from [Heroicons](https://github.com/tailwindlabs/heroicons) (Tailwind Labs, Inc.), a loader by kennyotsu (kotsu), and a drop zone from [Transitions.dev](https://transitions.dev/). See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

vector-ai is an independent work. It contains no code or assets from Vector Magic.
