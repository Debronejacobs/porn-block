// Offscreen document: dispatches image classification to dedicated workers.
// Performs magic-byte detection for animated media (GIF/WebP/APNG/MP4/etc)
// and multi-frame sampling at t=0/1/3s with worst-case verdict aggregation.
import { fileTypeFromBuffer } from "file-type";

// Frame timestamps for animated media sampling (t=0/1/3s)
const ANIMATED_TIMESTAMPS_MS = [0, 1000, 3000];

// Known animated media containers (video formats) - NOT decoded by ImageDecoder
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "avi", "mkv"]);

// Detect if a media type is animated (image format that can be animated)
// Video containers are NOT considered animated here - ImageDecoder cannot decode them
function isAnimatedType(type, ext) {
  if (!type) return false;
  // GIF is always animated
  if (type === "image/gif") return true;
  // WebP and APNG: check if animated via hasAlpha/APNG frame count
  if (type === "image/webp" || type === "image/apng") {
    // File-type's isAnimated flag distinguishes animated vs static webp/apng
    // Note: the actual animated check will be done via track.count <= 1 after decoding
    return true; // Will refine with track.count check in decoder branch
  }
  return false;
}

// Worker pool configuration
const WORKER_COUNT = Math.min(Math.max(navigator.hardwareConcurrency || 2, 2), 4);
const workers = [];
const workerBusy = new Set();
const waiting = [];
const workerJobs = new Map(); // reqId -> { respond, url, dataUrl }
let nextWorker = 0;
let animFrameSeq = 0;

// Initialize worker pool
for (let i = 0; i < WORKER_COUNT; i++) {
  const w = new Worker("classifier-worker.js");
  w.onmessage = onWorkerMessage;
  w.onerror = (e) => console.error("[offscreen] worker error:", e);
  workers.push(w);
}

function onWorkerMessage(e) {
  const { reqId, ok, probs, ms, source, unclassifiable, error, frames } = e.data;
  const job = workerJobs.get(reqId);
  if (!job) return; // stale message
  workerJobs.delete(reqId);

  // Mark worker free
  const workerIdx = workers.findIndex(w => w === e.target || w === e.source);
  if (workerIdx !== -1) workerBusy.delete(workers[workerIdx]);

  // Dispatch result
  if (ok) {
    const cacheKey = job.url || job.dataUrl;
    if (cacheKey && !cacheKey.startsWith("data:")) {
      cacheSet(cacheKey, { probs, ms: ms || 0, ts: Date.now() });
    }
    job.respond({ reqId, ok: true, probs, ms: ms || 0, source: source || "worker", frames });
  } else {
    job.respond({
      reqId,
      ok: false,
      unclassifiable: !!unclassifiable,
      error: error || "unknown error",
    });
  }

  // Start next job
  pump();
}

function pump() {
  while (waiting.length > 0) {
    // Find next idle worker (round-robin)
    let attempts = 0;
    while (attempts < WORKER_COUNT) {
      nextWorker = (nextWorker + 1) % WORKER_COUNT;
      const w = workers[nextWorker];
      if (!workerBusy.has(w)) {
        const job = waiting.shift();
        workerBusy.add(w);

        const reqId = job.reqId;
        workerJobs.set(reqId, { respond: job.respond, url: job.url, dataUrl: job.dataUrl });

        w.postMessage({
          reqId,
          url: job.url,
          dataUrl: job.dataUrl,
        });
        break;
      }
      attempts++;
    }
    if (attempts === WORKER_COUNT) break; // all workers busy
  }
}

// In-memory verdict cache: repeated URLs (CDN dupes, re-inserted thumbnails,
// the same poster seen across a page) resolve instantly — no fetch, decode,
// or inference. Stores raw probs so threshold changes at the content script
// still apply. Successes only: a transient failure or an unclassifiable
// reply is NOT cached, so it can still be retried later.
const CACHE_MAX = 2000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const verdictCache = new Map(); // url -> { probs, ms, ts }

// IndexedDB persistence keys
const DB_NAME = "pornblock_verdicts";
const DB_VERSION = 1;
const STORE_NAME = "verdicts";

// Lazily open a single IndexedDB connection reused across the session
let dbPromise = null;
function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "url" });
        }
      };
    });
  }
  return dbPromise;
}

function cacheGet(url) {
  const hit = verdictCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    verdictCache.delete(url);
    return null;
  }
  verdictCache.delete(url);
  verdictCache.set(url, hit); // refresh recency
  return hit;
}

async function cacheSet(url, val) {
  verdictCache.delete(url); // remove old to make room for new recency
  if (verdictCache.size >= CACHE_MAX) {
    verdictCache.delete(verdictCache.keys().next().value);
  }
  verdictCache.set(url, val);

  // Persist to IndexedDB (fire-and-forget; a full quota must never block classification)
  const entry = {
    url,
    probs: JSON.stringify(val.probs),
    ts: val.ts
  };
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(entry);
  } catch (e) {
    console.warn("[offscreen] IndexedDB cache write failed:", e);
  }
}

// Load cached verdicts on init
async function loadVerdictCache() {
  const now = Date.now();
  const expiryThreshold = now - CACHE_TTL_MS;
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const results = await new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    let loaded = 0;
    for (const entry of results) {
      if (entry.ts >= expiryThreshold) {
        verdictCache.set(entry.url, {
          probs: JSON.parse(entry.probs),
          ts: entry.ts
        });
        loaded++;
      }
    }
    if (loaded > 0) {
      console.log("[offscreen] loaded", loaded, "cached verdicts");
    }
  } catch (e) {
    console.warn("[offscreen] load cache failed:", e);
  }
}

// Load cached verdicts on init
loadVerdictCache().catch((e) => console.error("[offscreen] load cache failed", e));

// Shared helpers: chunked base64 encoding
function bufToBase64(bytes) {
  const CHUNK = 0x8000;
  let result = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    result += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(result);
}

function bytesToDataUrl(bytes, mime) {
  return "data:" + mime + ";base64," + bufToBase64(bytes);
}

// Process a CLASSIFY_URL message: fetch bytes, detect type, handle animated
async function processClassifyUrl(url, respond, reqId) {
  // Check cache first
  const cached = cacheGet(url);
  if (cached) {
    respond({ reqId, ok: true, probs: cached.probs, ms: cached.ms, source: "cache" });
    return;
  }

  let bytes;
  try {
    if (url.startsWith("data:")) {
      // Decode base64 to Uint8Array
      const base64 = url.split(",")[1];
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else {
      const response = await fetch(url, { credentials: "omit" });
      const arrayBuffer = await response.arrayBuffer();
      bytes = new Uint8Array(arrayBuffer);
    }
  } catch (e) {
    console.debug("[offscreen] fetch failed:", e?.message || e);
    respond({ reqId, ok: false, unclassifiable: true });
    return;
  }

  // Detect file type using magic bytes
  const t = await fileTypeFromBuffer(bytes);
  const mime = t?.mime;
  const ext = t?.ext;

  // Check if this is an animated type
  // Use both file-type's isAnimated flag AND mime type for animated formats
  // Note: video containers (mp4/webm/etc) return false here - they take static path
  const isAnimated = (t?.isAnimated === true) || isAnimatedType(mime, ext);
  if (isAnimated) {
    console.debug("[offscreen] animated type detected:", mime, ext, url);
    // Handle animated media with multi-frame sampling
    try {
      const decoder = new ImageDecoder({ data: bytes, type: mime });
      const track = decoder.tracks.selectedTrack;
      const frameCount = track.count;

      // If track.count <= 1, this is effectively static - classify once
      if (frameCount <= 1) {
        const dataUrl = bytesToDataUrl(bytes, mime || "application/octet-stream");
        const result = await new Promise(resolve => {
          waiting.push({ url: null, dataUrl, reqId, respond: resolve });
          pump();
        });
        if (result?.ok && result.probs) {
          cacheSet(url, { probs: result.probs, ms: result.ms, ts: Date.now() });
          respond({ reqId, ok: true, probs: result.probs, ms: result.ms, source: "static" });
        } else {
          respond({ reqId, ok: false, unclassifiable: true });
        }
        return;
      }

      // Sample at t=0/1/3s - find frame closest to each target timestamp
      // track.timestamp(i) returns microseconds
      const sampled = new Set();
      for (const targetMs of ANIMATED_TIMESTAMPS_MS) {
        const targetUs = targetMs * 1000; // convert ms to microseconds
        let bestIdx = 0;
        let bestDist = Infinity;

        for (let i = 0; i < frameCount; i++) {
          const frameTs = track.timestamp(i);
          const dist = frameTs - targetUs;
          const absDist = Math.abs(dist);

          if (absDist < bestDist) {
            bestDist = absDist;
            bestIdx = i;
          }
          // Early exit: timestamps increase, so once we pass the target
          // with increasing distance, we've found our best match
          if (dist > 0 && Math.abs(dist) > bestDist) {
            break;
          }
        }
        sampled.add(bestIdx);
      }

      // Decode each sampled frame (deduped by Set)
      const probsArray = [];
      let totalMs = 0;
      let frames = 0;

      for (const idx of sampled) {
        try {
          const d = await track.decode(idx);
          const canvas = new OffscreenCanvas(d.image.width, d.image.height);
          const ctx = canvas.getContext("2d");
          ctx.drawImage(d.image, 0, 0);
          d.image.close();

          const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
          const arrayBuffer = await blob.arrayBuffer();
          const frameBytes = new Uint8Array(arrayBuffer);
          const dataUrl = bytesToDataUrl(frameBytes, "image/jpeg");

          const start = performance.now();
          const result = await new Promise(resolve => {
            waiting.push({
              url: null,
              dataUrl,
              reqId: "a" + (++animFrameSeq),
              respond: (r) => resolve(r)
            });
            pump();
          });
          totalMs += performance.now() - start;

          // Use the result from the worker instead of checking the cache
          if (result?.ok && result.probs) {
            probsArray.push(result.probs);
            frames++;
          }
        } catch (e) {
          console.debug("[offscreen] frame decode error:", e?.message || e);
        }
      }

      if (probsArray.length === 0) {
        respond({ reqId, ok: false, unclassifiable: true });
        return;
      }

      console.log("[offscreen] animated:", frameCount, "frames,", probsArray.length, "sampled", url);

      // Aggregate verdicts: worst case wins (max of NSFL, NSFW)
      let maxNSFL = 0, maxNSFW = 0;
      for (const probs of probsArray) {
        maxNSFL = Math.max(maxNSFL, probs[0]);
        maxNSFW = Math.max(maxNSFW, probs[1]);
      }

      // Use min-of-p2 for SFW component instead of fabricating it
      const minSFW = Math.min(...probsArray.map(p => p[2]));
      const worstProbs = [maxNSFL, maxNSFW, minSFW];
      cacheSet(url, { probs: worstProbs, ms: totalMs, ts: Date.now() });
      respond({ reqId, ok: true, probs: worstProbs, ms: totalMs, source: "animated", frames, sampled: probsArray.length });

    } catch (e) {
      console.debug("[offscreen] animated decode failed, falling back to static:", e?.message || e);
      // Fall back to static classification
      const staticMime = mime || "application/octet-stream";
      const dataUrl = bytesToDataUrl(bytes, staticMime);
      const result = await new Promise(resolve => {
        waiting.push({ url: null, dataUrl, reqId, respond: resolve });
        pump();
      });
      if (result?.ok && result.probs) {
        cacheSet(url, { probs: result.probs, ms: result.ms, ts: Date.now() });
        respond({ reqId, ok: true, probs: result.probs, ms: result.ms, source: "static-fallback" });
      } else {
        respond({ reqId, ok: false, unclassifiable: true });
      }
    }
  } else {
    // Static image: route to worker pool
    const dataUrl = bytesToDataUrl(bytes, mime || "application/octet-stream");
    const result = await new Promise(resolve => {
      waiting.push({ url: null, dataUrl, reqId, respond: resolve });
      pump();
    });
    if (result?.ok && result.probs) {
      cacheSet(url, { probs: result.probs, ms: result.ms, ts: Date.now() });
      respond({ reqId, ok: true, probs: result.probs, ms: result.ms, source: "static" });
    } else {
      respond({ reqId, ok: false, unclassifiable: true, error: result?.error });
    }
  }
}

// Process a CLASSIFY_FRAME message (data URL from content script)
// Routes to worker pool
async function processClassifyFrame(dataUrl, respond, reqId) {
  const result = await new Promise(resolve => {
    waiting.push({ url: null, dataUrl, reqId, respond: resolve });
    pump();
  });
  if (result?.ok && result.probs) {
    respond({ reqId, ok: true, probs: result.probs, ms: result.ms, source: "frame" });
  } else {
    respond({ reqId, ok: false, unclassifiable: true, error: result?.error });
  }
}

// Message handler

// Message handler
chrome.runtime.onMessage.addListener(async (msg, sender, respond) => {
  if (msg?.target !== "offscreen") return;
  if (msg?.type !== "CLASSIFY_URL" && msg?.type !== "CLASSIFY_FRAME") return;

  if (msg?.type === "CLASSIFY_URL") {
    await processClassifyUrl(msg.url, respond, msg.reqId);
  } else if (msg?.type === "CLASSIFY_FRAME") {
    await processClassifyFrame(msg.dataUrl, respond, msg.reqId);
  }
  return true;
});