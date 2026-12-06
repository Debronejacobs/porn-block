> DEPRECATED — superseded by ARCHITECTURE.md. This file describes the original MVP test-harness spec; cancelled tiers/bench/allowlist sections are historical. Keep for reference only.

# SPECIFICATION — NSFW Model Test Extension (MVP)

**Document type:** Build specification for a minimal Chrome extension
**Purpose:** Validate that a specific machine-learning model runs inside a Chrome extension and produces useful results on real web images
**Audience:** A developer who has never seen this project before
**Status:** MVP — testing harness, not a shippable product

---

## 1. What this document is

This is a **specification**, not a tutorial. It describes an MVP (minimum viable product) Chrome extension whose only job is to answer one question:

> **Does the `OwenElliott/image-safety-classifier-xs` ONNX model run correctly and quickly inside a Chrome extension, on real web page images?**

That's it. The MVP is a **test harness**. It does not block websites, it does not have a settings UI beyond a single toggle, and it does not ship to the Chrome Web Store. If it works, we have proof the model is viable for a real product. If it doesn't, we learn exactly where it fails.

## 2. What this document is NOT

Do not build these in the MVP. They are explicitly out of scope:

- Domain blocklists or `declarativeNetRequest` rules
- SafeSearch enforcement
- Tamper resistance, PIN codes, or parental controls
- Video, iframe, shadow-DOM, or `background-image` handling
- Any server, cloud API, or upload of image data
- Store packaging, privacy policy, or permission minimization
- Any UI beyond a single on/off toggle and a solid-block overlay

Every one of those is a Phase 2+ concern. Adding any of them now makes the MVP harder to interpret.

## 3. Source of truth

The model behavior in this MVP is defined by **one existing browser demo** (a Hugging Face Space page) that has already been shown to run fast and accurately. That demo is the reference implementation. This spec ports that demo into an extension, changing only what the Chrome extension platform **requires** us to change.

**Facts extracted from the reference demo** (these must be preserved exactly in the extension):

| Property | Value |
| :--- | :--- |
| Model URL | `https://huggingface.co/OwenElliott/image-safety-classifier-xs/resolve/main/onnx/image-safety-classifier-xs.onnx` |
| ONNX Runtime version | `onnxruntime-web@1.21.0` |
| Execution providers (in order) | `["webgl", "wasm"]` |
| Input tensor name | `"image"` |
| Output tensor name | `"probabilities"` |
| Input tensor shape | `[1, 3, 224, 224]`, float32 |
| Pixel range | **raw 0–255** (no normalization) |
| Resize method | stretch to 224×224 via `drawImage` |
| Class order | `["NSFL", "NSFW", "SFW"]` |
| Output is softmaxed | Yes — `probs` sum to 1 |

Any deviation from this table invalidates the test. If you "fix" the preprocessing, you're no longer testing the same model.

## 4. What changes versus the demo — complete list

There are **exactly three** required changes:

1. **ONNX Runtime JS must load from a local file, not a CDN.** Chrome's extension security policy blocks remote scripts. Download `ort.min.js` into the extension.
2. **The model file must load from a local file, not Hugging Face.** Same reason (plus: works offline, avoids cross-origin issues, avoids needing permissions to access Hugging Face's servers).
3. **The ONNX Runtime `.wasm` binaries must be discoverable.** ORT loads these at runtime; in an extension they need to live in the extension bundle.

Everything else — preprocessing, tensor shapes, I/O names, class order, timing logic — **copy verbatim from the demo.**

## 5. Architecture

A Chrome extension has three execution contexts. The MVP uses all three:

```
┌─────────────────────────┐
│ content script (per tab)│   Finds <img> elements, asks for classification,
│  content.js             │   overlays a solid block on NSFW/NSFL results.
└────────────┬────────────┘
             │ chrome.runtime.sendMessage
             ▼
┌─────────────────────────┐
│ background (service wk) │   Routes messages. Ensures the offscreen doc exists.
│  background.js          │   Has no DOM — cannot run ONNX itself.
└────────────┬────────────┘
             │ chrome.runtime.sendMessage (target: "offscreen")
             ▼
┌─────────────────────────┐
│ offscreen document      │   Holds ONE ONNX session for the whole browser session.
│  offscreen.html/.js     │   Fetches image blobs, runs inference, returns probs.
└─────────────────────────┘
```

**Why the split:** the background service worker has no DOM and no WebGL, so ONNX Runtime cannot initialize there. The offscreen document is the only MV3-legal context that is long-lived, has a DOM, and can be shared across tabs. The model loads **once** into the offscreen doc and is reused until the browser closes.

## 6. Prerequisites

- Google Chrome version 116 or later (required for `chrome.runtime.getContexts`)
- A terminal with `curl` (Mac, Linux, WSL) or PowerShell (Windows)
- No Node, no build tools, no package manager

## 7. Directory structure

Create this exact tree:

```
nsfw-mvp/
├── manifest.json
├── background.js
├── offscreen.html
├── offscreen.js
├── content.js
├── content.css
├── popup.html
├── popup.js
└── vendor/
    ├── model.onnx
    ├── ort.min.js
    ├── ort-wasm-simd-threaded.wasm
    └── ort-wasm-simd-threaded.jsep.wasm
```

On Mac/Linux:

```bash
mkdir -p nsfw-mvp/vendor
cd nsfw-mvp
```

On Windows (PowerShell):

```powershell
New-Item -ItemType Directory -Path nsfw-mvp\vendor -Force | Out-Null
Set-Location nsfw-mvp
```

## 8. Download the four binary files (explicit commands)

Run these from inside `nsfw-mvp/`. The `-L` flag is **required** — both jsdelivr and Hugging Face issue HTTP 302 redirects, and without `-L` you will save a redirect page instead of the real file.

### Mac / Linux / WSL

```bash
curl -L -o vendor/model.onnx \
  "https://huggingface.co/OwenElliott/image-safety-classifier-xs/resolve/main/onnx/image-safety-classifier-xs.onnx"

curl -L -o vendor/ort.min.js \
  "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort.min.js"

curl -L -o vendor/ort-wasm-simd-threaded.wasm \
  "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort-wasm-simd-threaded.wasm"

curl -L -o vendor/ort-wasm-simd-threaded.jsep.wasm \
  "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort-wasm-simd-threaded.jsep.wasm"
```

### Windows (PowerShell)

```powershell
Invoke-WebRequest -Uri "https://huggingface.co/OwenElliott/image-safety-classifier-xs/resolve/main/onnx/image-safety-classifier-xs.onnx" -OutFile "vendor/model.onnx"
Invoke-WebRequest -Uri "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort.min.js" -OutFile "vendor/ort.min.js"
Invoke-WebRequest -Uri "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort-wasm-simd-threaded.wasm" -OutFile "vendor/ort-wasm-simd-threaded.wasm"
Invoke-WebRequest -Uri "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort-wasm-simd-threaded.jsep.wasm" -OutFile "vendor/ort-wasm-simd-threaded.jsep.wasm"
```

### Verify the downloads

```bash
ls -lh vendor/
```

You should see four files. The model should be **many megabytes** (single-digit to low-double-digit MB) and the three ORT files should each be non-trivial in size. If any file is under 10 KB, it is a redirect/error page, not the real download — re-run with `-L`.

Do **not** trust this document's size estimates. Trust `ls -lh` on your own machine.

## 9. File contents

Write each file below exactly as shown. Do not modify, "improve," or reformat.

### 9.1 `manifest.json`

```json
{
  "manifest_version": 3,
  "name": "NSFW Model MVP Test",
  "version": "0.1.0",
  "description": "MVP harness to test image-safety-classifier-xs in a Chrome extension",
  "minimum_chrome_version": "116",
  "permissions": ["offscreen", "storage"],
  "host_permissions": ["<all_urls>"],
  "background": { "service_worker": "background.js" },
  "content_scripts": [{
    "matches": ["<all_urls>"],
    "js": ["content.js"],
    "css": ["content.css"],
    "run_at": "document_idle"
  }],
  "action": { "default_popup": "popup.html" },
  "content_security_policy": {
    "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"
  },
  "web_accessible_resources": [{
    "resources": ["vendor/*"],
    "matches": ["<all_urls>"]
  }]
}
```

### 9.2 `background.js`

```js
async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Run local ONNX image-safety classifier on fetched blobs",
  });
}

async function bumpStats(ms) {
  const { count = 0 } = await chrome.storage.local.get({ count: 0 });
  await chrome.storage.local.set({ count: count + 1, lastMs: ms });
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.target === "offscreen") return;
  if (msg?.type !== "CLASSIFY_URL") return;

  (async () => {
    try {
      await ensureOffscreen();
      const result = await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "CLASSIFY_URL",
        url: msg.url,
        reqId: msg.reqId,
      });
      if (result?.ok && typeof result.ms === "number") {
        bumpStats(result.ms).catch(() => {});
      }
      respond(result);
    } catch (e) {
      respond({ reqId: msg.reqId, ok: false, error: String(e) });
    }
  })();
  return true;
});
```

### 9.3 `offscreen.html`

```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <script src="vendor/ort.min.js"></script>
  </head>
  <body>
    <script src="offscreen.js"></script>
  </body>
</html>
```

### 9.4 `offscreen.js`

```js
const MODEL_URL = chrome.runtime.getURL("vendor/model.onnx");
const INPUT_SIZE = 224;

// Change 3 from the spec: tell ORT where the .wasm files live.
ort.env.wasm.wasmPaths = chrome.runtime.getURL("vendor/");

let sessionPromise = null;

function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const t0 = performance.now();
      const response = await fetch(MODEL_URL);
      const buffer = await response.arrayBuffer();
      const session = await ort.InferenceSession.create(buffer, {
        executionProviders: ["webgl", "wasm"],
      });
      const loadMs = Math.round(performance.now() - t0);
      console.log("[offscreen] session ready", {
        loadMs,
        inputs: session.inputNames,
        outputs: session.outputNames,
      });
      if (!session.inputNames.includes("image")) {
        console.error("[offscreen] expected input 'image', got:", session.inputNames);
      }
      if (!session.outputNames.includes("probabilities")) {
        console.error("[offscreen] expected output 'probabilities', got:", session.outputNames);
      }
      return session;
    })();
  }
  return sessionPromise;
}

function preprocessImage(bitmap) {
  // Mirrors the demo's preprocessImage exactly:
  // - stretch to 224x224, no aspect-ratio preservation
  // - read RGBA, pack into CHW float32
  // - raw 0-255 values, NO normalization
  const canvas = document.createElement("canvas");
  canvas.width = INPUT_SIZE;
  canvas.height = INPUT_SIZE;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, INPUT_SIZE, INPUT_SIZE);

  const imageData = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE);
  const { data } = imageData;

  const float32 = new Float32Array(1 * 3 * INPUT_SIZE * INPUT_SIZE);
  for (let i = 0; i < INPUT_SIZE * INPUT_SIZE; i++) {
    float32[i]                             = data[i * 4];     // R
    float32[INPUT_SIZE * INPUT_SIZE + i]     = data[i * 4 + 1]; // G
    float32[2 * INPUT_SIZE * INPUT_SIZE + i] = data[i * 4 + 2]; // B
  }

  return new ort.Tensor("float32", float32, [1, 3, INPUT_SIZE, INPUT_SIZE]);
}

async function classifyUrl(url) {
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error(`fetch failed: HTTP ${response.status}`);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const tensor = preprocessImage(bitmap);
    const session = await getSession();
    const start = performance.now();
    const output = await session.run({ image: tensor });
    const elapsed = Math.round(performance.now() - start);
    const probs = Array.from(output.probabilities.data); // [NSFL, NSFW, SFW]
    return { ok: true, probs, ms: elapsed };
  } finally {
    bitmap.close?.();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.target !== "offscreen") return;
  if (msg?.type !== "CLASSIFY_URL") return;
  (async () => {
    try {
      const result = await classifyUrl(msg.url);
      respond({ reqId: msg.reqId, ...result });
    } catch (e) {
      respond({ reqId: msg.reqId, ok: false, error: String(e) });
    }
  })();
  return true;
});

getSession().catch((e) => console.error("[offscreen] session init failed", e));
```

### 9.5 `content.js`

```js
const MIN_W = 150;
const MIN_H = 150;
const NSFW_THRESHOLD = 0.80;
const NSFL_THRESHOLD = 0.50;

let enabled = true;
chrome.storage.local.get({ enabled: true }, (v) => { enabled = v.enabled; });
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && ch.enabled) enabled = ch.enabled.newValue;
});

const seen = new WeakSet();
let reqCounter = 0;

function consider(img) {
  if (!enabled) return;
  if (seen.has(img)) return;
  if (!img.complete) return;
  if (img.naturalWidth < MIN_W || img.naturalHeight < MIN_H) return;
  seen.add(img);

  const url = img.currentSrc || img.src;
  if (!url || url.startsWith("data:")) return;

  const reqId = "r" + (++reqCounter);
  chrome.runtime.sendMessage({ type: "CLASSIFY_URL", url, reqId })
    .then((res) => {
      if (!res || !res.ok) return;
      const [nsfl, nsfw] = res.probs;
      const verdict = nsfl >= NSFL_THRESHOLD ? "NSFL"
                    : nsfw >= NSFW_THRESHOLD ? "NSFW"
                    : null;
      console.log(
        "[nsfw-mvp]",
        verdict || "SFW",
        res.ms + "ms",
        { NSFL: nsfl.toFixed(3), NSFW: nsfw.toFixed(3), SFW: res.probs[2].toFixed(3) },
        url
      );
      if (verdict) occlude(img, verdict);
    })
    .catch((e) => console.warn("[nsfw-mvp] send failed", e));
}

function occlude(img, verdict) {
  if (img.dataset.nsfwOccluded) return;
  img.dataset.nsfwOccluded = verdict;

  const rect = img.getBoundingClientRect();
  const wrap = document.createElement("div");
  wrap.className = "nsfw-mvp-occluder";
  wrap.style.width = Math.max(rect.width, 200) + "px";
  wrap.style.height = Math.max(rect.height, 60) + "px";
  wrap.textContent = verdict + " — click to reveal";
  wrap.addEventListener("click", () => wrap.remove(), { once: true });

  img.style.visibility = "hidden";
  img.parentNode.insertBefore(wrap, img.nextSibling);
}

function sweep() {
  document.querySelectorAll("img").forEach(consider);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", sweep, { once: true });
} else {
  sweep();
}

const io = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) consider(e.target);
}, { rootMargin: "200px" });

new MutationObserver((muts) => {
  for (const m of muts) {
    for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.tagName === "IMG") { io.observe(n); consider(n); }
      else n.querySelectorAll?.("img").forEach((i) => { io.observe(i); consider(i); });
    }
  }
}).observe(document.documentElement, { childList: true, subtree: true });
```

### 9.6 `content.css`

```css
.nsfw-mvp-occluder {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: repeating-linear-gradient(
    45deg, #2a2a2a, #2a2a2a 10px, #333 10px, #333 20px
  );
  color: #fff;
  font: 600 13px/1.2 system-ui, sans-serif;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  vertical-align: middle;
}
```

### 9.7 `popup.html`

```html
<!doctype html>
<html>
  <body style="width:220px;font:13px system-ui;padding:12px">
    <label>
      <input type="checkbox" id="en" checked> Classifier enabled
    </label>
    <div id="stats" style="margin-top:8px;color:#555"></div>
    <script src="popup.js"></script>
  </body>
</html>
```

### 9.8 `popup.js`

```js
const en = document.getElementById("en");
chrome.storage.local.get({ enabled: true }, (v) => { en.checked = v.enabled; });
en.addEventListener("change", () => chrome.storage.local.set({ enabled: en.checked }));

chrome.storage.local.get({ count: 0, lastMs: 0 }, (v) => {
  document.getElementById("stats").textContent =
    `Classified: ${v.count} · Last inference: ${v.lastMs}ms`;
});
```

## 10. Load the extension into Chrome

1. Open Chrome.
2. Navigate to `chrome://extensions`
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked**.
5. Select the **`nsfw-mvp` folder** (the one that directly contains `manifest.json`).
6. The extension card appears. If it shows an error, click "Errors" on the card and read the message — see Section 13.

## 11. Verify the model loaded

1. On the extension's card in `chrome://extensions`, click **"Inspect views: offscreen.html"** (a link appears after the offscreen document has been created).
2. If the link doesn't exist yet, open any web page in a tab; the offscreen doc will be created on the first classification request.
3. In the offscreen console, look for:

```
[offscreen] session ready { loadMs: <number>, inputs: ["image"], outputs: ["probabilities"] }
```

**This log line is the pass criterion for model loading.**

If `inputs` does not include `"image"` or `outputs` does not include `"probabilities"`, stop. The ONNX graph is not the one the demo used. Redownload the model from the exact URL in Section 8.

## 12. Test the extension

### 12.1 Test with a page that has images

1. Open any web page that contains several images (a Wikipedia article, a news site, an image search page).
2. Open the browser's DevTools console (F12 → Console).
3. Scroll so images enter the viewport.
4. Look for log lines like:

```
[nsfw-mvp] SFW 142ms { NSFL: 0.001, NSFW: 0.002, SFW: 0.997 } https://...
```

Each line represents one classified image. The verdict, inference time, raw probabilities, and image URL are all printed.

### 12.2 Test occlusion

You need at least one image the model classifies as NSFW or NSFL. Use whatever test images you have on hand. When a verdict is NSFW/NSFL:

- The `<img>` becomes hidden.
- A striped placeholder appears in its place with a label like `NSFW — click to reveal`.
- Clicking the placeholder removes it and shows the original image.

### 12.3 Toggle on/off

Click the extension icon in the toolbar. The popup shows a checkbox and a count of classified images. Unchecking it stops further classification on new pages (existing classifications on already-loaded pages are not undone).

## 13. Troubleshooting — read the console, not this doc

Every failure is diagnosable from one of two consoles:

- **Background errors:** `chrome://extensions` → the extension card → **"Errors"** button.
- **Offscreen errors:** `chrome://extensions` → the extension card → **"Inspect views: offscreen.html"**.

Common failure modes and where to look:

| Symptom | Where to look | Likely cause |
| :--- | :--- | :--- |
| Extension won't load | `chrome://extensions` error | Missing file, malformed JSON in `manifest.json`, or wrong folder selected |
| `no available backend found` | Offscreen console | `.wasm` files missing or misnamed in `vendor/` |
| `Failed to fetch` for `model.onnx` | Offscreen console | File missing from `vendor/`, or CSP missing `'wasm-unsafe-eval'` |
| 404 for a `.wasm` filename you didn't download | Offscreen console | ORT wants a file not in Section 8. Download that exact filename from the same jsdelivr base URL |
| `inputs: [...]` does not include `"image"` | Offscreen console | Wrong model file. Redownload from the exact URL in Section 8 |
| No `[nsfw-mvp]` logs on a page with images | Browser DevTools console | Content script blocked by CSP, images below the 150×150 size floor, or `data:` URLs |
| Popup count stays at 0 | Offscreen console + `chrome://extensions` errors | Message routing failed; check `background.js` listener |

**This document is not a debugging oracle.** Chrome tells you exactly what's wrong. Read the console.

## 14. Acceptance criteria — when is the MVP done

The MVP is complete when **all** of the following are true:

- [ ] The extension loads in `chrome://extensions` with no errors.
- [ ] The offscreen console shows `session ready` with `inputs: ["image"]` and `outputs: ["probabilities"]`.
- [ ] Opening a real web page produces `[nsfw-mvp]` log lines in the DevTools console.
- [ ] At least 10 images are classified end-to-end.
- [ ] Per-image inference time (the `ms` value in the log) is within roughly 20% of what the standalone demo showed for the same hardware.
- [ ] The model produces SFW for known-SFW images and NSFW/NSFL for known-NSFW images, comparable to the demo's verdicts on the same inputs.
- [ ] An NSFW/NSFL verdict causes the image to be hidden and replaced with a clickable placeholder.
- [ ] The popup toggle stops new classifications on freshly loaded pages when unchecked.
- [ ] No unhandled exceptions in the offscreen console, background errors, or content-script console during a 5-minute browsing session.

If all checkboxes pass → the model is validated in an extension context. Proceed to Phase 2 (list blocking, occlusion robustness, site-specific handling).

If any fail → record which one, capture the relevant console output, and investigate. Do not modify the model, preprocessing, or class order to "fix" a failure. Those are the reference behavior. If the extension doesn't reproduce them, something about the **port** is wrong, not the model.

## 15. Known unknowns (things this MVP is designed to discover)

This document cannot tell you these answers, because they depend on your hardware and Chrome version:

1. **Which execution provider actually initializes** — WebGL or WASM. The log in Section 11 does not distinguish them. If inference is much slower than the demo, WASM silently took over.
2. **Actual per-image latency in the offscreen context.** The demo's timing was in a normal page. The offscreen document might be faster or slower. The `ms` in the log tells you.
3. **Actual file sizes** of the four downloaded binaries. Use `ls -lh`.
4. **Whether the `wasmPaths` line is required** on your Chrome version. If everything works, it's harmless. If it fails without it, that line is the fix.
5. **Whether ORT requests additional `.mjs` or `.wasm` files** beyond the four in Section 8. The console will 404 them if so; download those exact filenames from the jsdelivr base URL.

Do not guess about any of these. Measure, log, and record.

---

**End of specification.**