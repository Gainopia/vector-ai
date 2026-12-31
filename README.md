# vector.ai

**vector.ai** is a free Windows app that turns logos and artwork into clean, editable vectors. Tracing runs locally: no image upload, account, or internet connection is needed unless you choose an AI-assisted feature.

![The original pixels on the left of the line, the vector on the right](docs/compare.webp)

## Features

- Traces PNG, JPG, WebP, BMP, GIF, TIFF and PSD images with automatic or adjustable settings.
- Compares the result with the original under a draggable divider.
- Edits points, colors, strokes, layers, shapes, text, and joins or cuts shapes.
- Adds text in any font on your computer, Arabic included, as vector shapes.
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

## Install

You need 64-bit Windows 10 (version 1809 or later) or Windows 11, with Edge or Chrome.

Windows may show a warning when opening the setup file because it is not digitally signed. Choose **More info**, then **Run anyway**.

## Build and test

You need the .NET 10 SDK and Node.js. The interface tests also need Edge, and building the Windows installer needs Inno Setup 6.

```sh
node --test
dotnet publish -c Release --self-contained false -o dist
powershell -ExecutionPolicy Bypass -File installer\build.ps1
```

The last command makes `installer\vector.ai-Setup.exe`. No JavaScript or npm packages are used.

## Code layout

| File | Purpose |
| --- | --- |
| `wwwroot/engine.js` | Local vector engine: color segmentation and shared-boundary Bezier shapes |
| `wwwroot/refine.js`, `worker.js` | High-accuracy tracing and worker pool |
| `wwwroot/ai.js` | Optional AI provider requests and strict output validation |
| `wwwroot/export.js` | SVG, PDF, EPS, AI, DXF and EMF writers |
| `wwwroot/edit.js`, `geometry.js` | Editable drawing tools, selection, undo, pen, shapes, points and booleans |
| `wwwroot/app.js`, `ui.js`, `text.js` | App state, interface, and English/Arabic labels |
| `wwwroot/upload.js`, `sound.js`, `psd.js` | File drop zone, sounds, and PSD reading |
| `Program.cs` | Windows host, image decoding, text outlines, and opening saved exports |

## Rights

Copyright © 2026 Gainopia. All rights reserved. The code is here to read; it has no open-source license yet, so please ask before you reuse it.

Parts by others, under the MIT License: icons from [Heroicons](https://github.com/tailwindlabs/heroicons) (Tailwind Labs, Inc.), a loader by kennyotsu (kotsu), and a drop zone from [Transitions.dev](https://transitions.dev/). See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

vector.ai is an independent work. It contains no code or assets from Vector Magic.
