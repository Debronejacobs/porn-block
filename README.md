# NSFW Model Test Extension (MVP)

A Chrome extension that uses a local ONNX model to detect and block NSFW images in real-time.

## Features

- **Local inference**: Runs ONNX model in an offscreen document (no data leaves your browser)
- **Real-time scanning**: Monitors images, videos, and CSS backgrounds on the page using IntersectionObserver
- **Comprehensive media support**:
  - Images (static, `<img>`)
  - Videos (playing frames + paused first frame)
  - GIF, WebP, APNG (animated formats with frame sampling)
  - Canvas/WebGL elements
  - Blob: URLs (page-scoped images)
  - Data: URIs
  - CSS `background-image` on divs, sections, articles, etc.
  - Shadow DOM content
- **Configurable thresholds**: Separate NSFW and NSFL (Not Safe For Life) thresholds
- **Blurred while pending, darkened when flagged**: images awaiting analysis are blurred; an NSFW/NSFL verdict darkens the image fully (solid black, hover indicator) so content stays unreadable; SFW images render normally
- **Popup controls**: Toggle on/off and view statistics

## Project Structure

```
src/
├── background.js      # Service worker - manages offscreen doc & messaging
├── content.js         # Content script - scans images, requests classification
├── content.css        # Styles for occlusion overlay
├── offscreen.js       # Offscreen document - runs ONNX inference
├── offscreen.html     # Offscreen document HTML
├── popup.js           # Popup UI logic
├── popup.html         # Popup HTML
├── manifest.json      # Manifest V3
├── vendor/            # vendored files (model.onnx, ort-wasm, ort.min.js)
├── rules/             # DNR rulesets
└── popup.html, blocked.html  # UI pages
```

## Setup

1. **Install dependencies:**
   ```bash
   bun install
   ```

2. **Add your ONNX model:**
   Place your `model.onnx` file in `src/vendor/` (expects input shape `[1, 3, 224, 224]`, output shape `[1, 3]` for [SFW, NSFW, NSFL] probabilities)

3. **Build the extension:**
   ```bash
   bun run build
   ```
   Output will be in `dist/`

4. **Load in Chrome:**
   - Open `chrome://extensions/`
   - Enable "Developer mode"
   - Click "Load unpacked" and select the `dist/` folder

## Model Requirements

The extension expects an ONNX model with:
- **Input**: `input` - shape `[1, 3, 224, 224]` (RGB, normalized with ImageNet mean/std)
- **Output**: `image` - shape `[1, 3]` (probabilities for [SFW, NSFW, NSFL])

You can use models like:
- [nsfwjs](https://github.com/infinitered/nsfwjs) converted to ONNX
- Custom trained models with the same input/output signature

## Development

```bash
# Build with watch mode (not fully implemented yet)
bun run dev
```

## Architecture

```
┌─────────────┐     ┌─────────────┐     ┌──────────────────┐
│  Content    │────▶│ Background  │────▶│   Offscreen      │
│  Script     │     │  (SW)       │     │  Document        │
│             │     │             │     │  (ONNX WASM)     │
│ - Find imgs │     │ - Lifecycle │     │                  │
│ - Request   │     │ - Storage   │     │ - Load model     │
│   classify  │     │ - Routing   │     │ - Preprocess     │
│ - Occlude   │     │             │     │ - Inference      │
└─────────────┘     └─────────────┘     └──────────────────┘
       ▲                                        │
       │         ┌─────────────┐                │
       └────────▶│   Popup     │◀───────────────┘
                 │  (Controls) │
                 └─────────────┘
```

## Permissions

- `storage` - Persist enabled state and statistics
- `offscreen` - Run ONNX inference in offscreen document
- `activeTab` - Access current tab for classification
- `scripting` - Inject content script
- `host_permissions: <all_urls>` - Classify images from any origin

## Content Security Policy

The extension uses `'wasm-unsafe-eval'` for onnxruntime-web's WASM compilation.

## Troubleshooting

- **Model not loading**: Check that `model.onnx` is in `dist/vendor/` after build
- **WASM errors**: Ensure `ort-wasm/` folder is copied to `dist/vendor/`
- **No classifications**: Check offscreen document console (DevTools → Offscreen documents)
- **CSP errors**: Verify `content_security_policy` in manifest

## License

MIT