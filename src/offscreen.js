// Offscreen document: dispatches image classification to dedicated workers.
// Each worker loads its own ORT session and processes jobs sequentially.
// The main thread is a dumb round-robin dispatcher.

// Worker pool configuration
const WORKER_COUNT = Math.min(Math.max(navigator.hardwareConcurrency || 2, 2), 4);
const workers = [];
const workerBusy = new Set();
const waiting = [];
const workerJobs = new Map(); // reqId -> { respond, url, dataUrl }
let nextWorker = 0;

// Initialize worker pool
for (let i = 0; i < WORKER_COUNT; i++) {
  const w = new Worker("classifier-worker.js");
  w.onmessage = onWorkerMessage;
  w.onerror = (e) => console.error("[offscreen] worker error:", e);
  workers.push(w);
}

function onWorkerMessage(e) {
  const { reqId, ok, probs, ms, source, unclassifiable, error } = e.data;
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
    job.respond({ reqId, ok: true, probs, ms: ms || 0, source: source || "worker" });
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

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.target !== "offscreen") return;
  if (msg?.type !== "CLASSIFY_URL" && msg?.type !== "CLASSIFY_FRAME") return;

  waiting.push({ url: msg.url, dataUrl: msg.dataUrl, reqId: msg.reqId, respond });
  pump();
  return true; // async response
});