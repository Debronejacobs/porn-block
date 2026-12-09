# PornBlock — Local NSFW Blocker

A Chrome extension (MV3) that blocks pornographic content at the cheapest tier that works: explicit URL/domain blocking at the network layer (declarativeNetRequest), plus on-device image classification of anything that slips through. No images, text, or browsing data ever leave your machine.

## How it works

- **Tier 0 — URL/domain blocking:** 4 static DNR rulesets (~77k porn domains from StevenBlack/hosts, batched ~500–1000 per rule). Navigations to blocked domains hit `blocked.html`; subresources are silently blocked. Wholesale atomic replacement runs on a daily alarm (upstream removals ignored — safe staleness, no snapshot store).
- **Tier 1 — Cheap filters:** smallest-first triage. Elements under ~100 px on both axes are decorative and released without inference; hidden/SVG/icons skipped.
- **Tier 2 — Vision:** per-element ONNX inference (`image-safety-classifier-xs`, 13 MB, input `[1,3,224,224]` raw 0-255 CHW, output probabilities `[NSFL, NSFW, SFW]`). Runs once per browser session in an offscreen document with a pool of 3 threads. NSFW ≥ 0.55 blocks; NSFL ≥ 0.55 blocks; everything else is SFW.
- **Media scanned:** images (static + lazy-loaded), videos (playing frames, paused first frame), GIF/WebP/APNG frame sampling, Canvas/WebGL surfaces, blob: images, data: URIs, CSS background-images, open shadow DOM.
- **Policy:** unclassifiable (cross-origin taint, fetch failure, undecodable source) ⇒ leave visible, never evidence, never retry. Fail-closed blur until a verdict lands; nothing is permanently left blurred.

## Setup

```
git clone https://github.com/Debronejacobs/porn-block.git
cd porn-block
bun install
bun run build   # copies src/ -> dist/
```

Then in Chrome: `chrome://extensions/` → Developer mode → Load unpacked → select the `dist/` folder.

## Permissions

- `storage` — enabled state, stats, user blocks
- `offscreen` — run ONNX inference in an offscreen document
- `alarms` — daily blocklist refresh
- `declarativeNetRequest` — static + dynamic block rules
- `host_permissions: <all_urls>` — classify images from any origin
- Works in incognito/private windows (independent per-window sessions; blocklist applies in both modes)

## Project structure

```
src/
├── content/          # Content script (6 ordered classic-script files sharing global scope)
│   ├── core.js            # Constants, state, observers, verdict rule
│   ├── occlusion.js       # Occlude/reveal/block media functions
│   ├── discovery.js       # Watch/process/route image and shadow-DOM discovery
│   ├── sampler.js         # Video/GIF/canvas frame sampling + poster/blob paths
│   ├── backgrounds.js     # CSS background-image discovery + classification
│   └── init.js            # MutationObserver bootstrap + initial sweep
├── content.css       # Pending-blur + occlude styles
├── background.js     # Service worker — DNR management, message router, offscreen lifecycle
├── offscreen.js      # ONNX session + per-image/frame classification
├── offscreen.html    # Offscreen document shell
├── popup.html/js     # Toggle, stats, user-block list
├── blocked.html      # Block page UI
├── manifest.json     # Manifest V3
├── vendor/           # model.onnx, ort-wasm binaries, ort.min.js
└── rules/            # porn-1..porn-4.json static DNR rulesets + meta.json
```

## Permissions note

The manifest no longer requests `activeTab` or `scripting` — the content script is declared statically (`document_start`, `all_frames`), and everything else rides on `offscreen` + `declarativeNetRequest`.

## Known limitations (v1)

- Only Chrome desktop; Android unsupported.
- Cross-origin `<video>` sources taint the canvas → classified unclassifiable → visible (by design).
- DRM/EME content is unreadable → covered by the unclassifiable policy.
- No allowlist (the upstream list is porn-specific); escape hatch is one-click unblock per URL.
- No text model / keyword priors for v1.

## License

MIT