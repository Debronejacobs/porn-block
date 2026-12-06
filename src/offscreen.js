// Offscreen document: loads the ONNX model once and classifies image URLs.
// Loads the ONNX model once per browser session; classifies image URLs (offscreen fetch, host permissions) and in-page sampled frames.

const MODEL_URL = chrome.runtime.getURL("vendor/model.onnx");
const INPUT_SIZE = 224;

// Tell ORT where the .wasm binaries live (same folder as ort.min.js)
ort.env.wasm.wasmPaths = chrome.runtime.getURL("vendor/");
// Multithreaded wasm requires SharedArrayBuffer, which is only exposed in
// cross-origin-isolated documents (offscreen.html sets COOP: same-origin +
// COEP: credentialless). If the isolation didn't take effect, SAB is
// undefined and we fall back to a single thread — no crash, just slower.
const nThreads = (typeof SharedArrayBuffer !== "undefined")
  ? (navigator.hardwareConcurrency || 4)
  : 1;
ort.env.wasm.numThreads = nThreads;
console.log("[offscreen] wasm threads:", nThreads,
  "| crossOriginIsolated:", crossOriginIsolated);

let sessionPromise = null;

// Small parallel pool: fast enough that pre-blurred pages resolve quickly,
// bounded so image-heavy pages can't flood the machine with inferences.
const MAX_CONCURRENT = 3;
let active = 0;
const waiting = [];

function pump() {
  while (active < MAX_CONCURRENT && waiting.length > 0) {
    const job = waiting.shift();
    active++;
    classifyJob(job)
      .then((result) => job.respond({ reqId: job.reqId, ...result }))
      .catch((e) => job.respond({
        reqId: job.reqId,
        ok: false,
        unclassifiable: !!e?.unclassifiable,
        error: String(e?.message || e),
      }))
      .finally(() => {
        active--;
        pump();
      });
  }
}

function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const t0 = performance.now();
      const response = await fetch(MODEL_URL);
      if (!response.ok) throw new Error(`model fetch failed: HTTP ${response.status}`);
      const buffer = await response.arrayBuffer();
      // The vendored ort.min.js (1.21.0) is the wasm-only build — WebGL is not
      // compiled in, so requesting it only produces a console warning.
      const session = await ort.InferenceSession.create(buffer, {
        executionProviders: ["wasm"],
      });
      console.log("[offscreen] session ready", {
        loadMs: Math.round(performance.now() - t0),
        inputs: session.inputNames,
        outputs: session.outputNames,
      });
      return session;
    })();
  }
  return sessionPromise;
}

function preprocessImage(bitmap) {
  // Exactly the demo's preprocessing: stretch to 224x224, RGBA -> CHW float32,
  // raw 0-255 values, no normalization.
  const canvas = document.createElement("canvas");
  canvas.width = INPUT_SIZE;
  canvas.height = INPUT_SIZE;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, INPUT_SIZE, INPUT_SIZE);

  const { data } = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE);

  const float32 = new Float32Array(1 * 3 * INPUT_SIZE * INPUT_SIZE);
  for (let i = 0; i < INPUT_SIZE * INPUT_SIZE; i++) {
    float32[i] = data[i * 4];                                   // R
    float32[INPUT_SIZE * INPUT_SIZE + i] = data[i * 4 + 1];     // G
    float32[2 * INPUT_SIZE * INPUT_SIZE + i] = data[i * 4 + 2]; // B
  }

  return new ort.Tensor("float32", float32, [1, 3, INPUT_SIZE, INPUT_SIZE]);
}

function unclassifiable(message) {
  const err = new Error(message);
  err.unclassifiable = true; // per ARCHITECTURE §5.3: leave visible, never evidence
  return err;
}

// In-memory verdict cache: repeated URLs (CDN dupes, re-inserted thumbnails,
// the same poster seen across a page) resolve instantly — no fetch, decode,
// or inference. Stores raw probs so threshold changes at the content script
// still apply. Successes only: a transient failure or an unclassifiable
// reply is NOT cached, so it can still be retried later.
const CACHE_MAX = 2000;
const verdictCache = new Map(); // url -> { probs, ms }
function cacheGet(url) {
  const hit = verdictCache.get(url);
  if (hit) { // refresh recency (Map keeps insertion order)
    verdictCache.delete(url);
    verdictCache.set(url, hit);
  }
  return hit;
}
function cacheSet(url, val) {
  if (verdictCache.size >= CACHE_MAX) {
    verdictCache.delete(verdictCache.keys().next().value);
  }
  verdictCache.set(url, val);
}

async function classifyUrl(url) {
  const cached = cacheGet(url);
  if (cached) return { ok: true, probs: cached.probs, ms: 0, source: "cache" };
  const session = await getSession();
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error(`fetch failed: HTTP ${response.status}`);

  // Non-image payloads (HTML pages served to <img> placeholders, JSON, etc.)
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType && !contentType.startsWith("image/") && contentType !== "application/octet-stream") {
    throw unclassifiable(`not an image (content-type: ${contentType})`);
  }

  let bitmap;
  try {
    const blob = await response.blob();
    bitmap = await createImageBitmap(blob);
  } catch (e) {
    // Undecodable: SVG without intrinsic size, corrupt data, unsupported format
    throw unclassifiable(`undecodable image: ${e?.message || e}`);
  }
  try {
    const tensor = preprocessImage(bitmap);
    const start = performance.now();
    const output = await session.run({ image: tensor });
    const elapsed = Math.round(performance.now() - start);
    const probs = Array.from(output.probabilities.data); // [NSFL, NSFW, SFW]
    // No verdict caching for data: URLs: the key is a multi-MB payload,
    // unique per element — up to 2000 of them would blow offscreen memory.
    if (!url.startsWith("data:")) cacheSet(url, { probs, ms: elapsed });
    return { ok: true, probs, ms: elapsed };
  } finally {
    bitmap.close?.();
  }
}
// Frames arrive as JPEG data-URLs (sampled <video> / <img>.gif in the page).
// Same session, same preprocessing, same pool cap as CLASSIFY_URL — frames
// and images share one vision session.
function classifyJob(job) {
  return job.dataUrl ? classifyFrame(job.dataUrl) : classifyUrl(job.url);
}

async function classifyFrame(dataUrl) {
  const session = await getSession();

  let bitmap;
  try {
    const blob = await (await fetch(dataUrl)).blob();
    bitmap = await createImageBitmap(blob);
  } catch (e) {
    // Undecodable / malformed frame payload
    throw unclassifiable(`undecodable frame: ${e?.message || e}`);
  }
  try {
    const tensor = preprocessImage(bitmap);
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
  if (msg?.type !== "CLASSIFY_URL" && msg?.type !== "CLASSIFY_FRAME") return;

  waiting.push({ url: msg.url, dataUrl: msg.dataUrl, reqId: msg.reqId, respond });
  pump();
  return true;
});

getSession().catch((e) => console.error("[offscreen] session init failed", e));
