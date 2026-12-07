// PornBlock content script — core. Loads 1st of 6. Shared global scope with its siblings.
// Provides: all constants, state, observers (io, mediaIo), verdictFromProbs, contextValid, isClassifiableUrl, declaredSize.
// Depends on: none (first file; later files may reference these bindings).

const MIN_W = 100;
const MIN_H = 100;
const PREBLUR_MIN = 100;
const NSFW_THRESHOLD = 0.55; // user-tuned 2026-12: 0.55 (raised from 0.48 to cut false blocks on SFW media); balance misses vs false blocks
const NSFL_THRESHOLD = 0.55; // user-tuned 2026-12: 0.55
// Video persistence + degenerate-frame gate (logic in sampler.js):
// a video only stops after PERSIST_REQUIRED of the last PERSIST_WINDOW
// samples are NSFW/NSFL; near-black or flat frames are skipped before
// they reach the model. Luminance 0-255; variance per-pixel (max 65025).
const PERSIST_WINDOW = 3;
const PERSIST_REQUIRED = 2;
const DEGEN_PROBE = 32;      // downsample size for the luminance stats
const DEGEN_MAX_MEAN = 8;    // mean<8 => black screen
const DEGEN_MIN_VAR = 10;    // variance<10 (sigma ~3) => solid-color / empty frame
const mediaWindows = new WeakMap(); // el -> number[] (last PERSIST_WINDOW verdicts, 1=hit)
// The one verdict rule, shared by every block site (image URLs, video
// frames, video posters). NSFL (extreme) blocks on its threshold; NSFW
// (sexual/porn) blocks on its threshold; everything else is SFW. No
// top-class hair-trigger: a coin-flip NSFL-top on an uncertain frame
// (e.g. a gory action-movie shot) must NOT block — only a confident NSFL
// crossing the threshold does.
function verdictFromProbs(probs) {
  const [nsfl, nsfw] = probs;
  if (nsfl >= NSFL_THRESHOLD) return "NSFL";
  if (nsfw >= NSFW_THRESHOLD) return "NSFW";
  return null;
}

const PROXIMITY = 400; // px beyond viewport where we start classifying

const ANIMATED_RE = /\.(gif|webp|apng)($|[?#])/i; // animated formats -> frame sampler
const DATA_URL_MAX = 4_000_000; // chars — beyond this the embedded payload is not worth classifying

let enabled = true;
chrome.storage.local.get({ enabled: true }, (v) => { enabled = v.enabled; });
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== "local" || !ch.enabled) return;
  enabled = ch.enabled.newValue;
  if (!enabled) revealAll();
  else rearmMedia();
});

// Content-side URL verdict cache: instant verdicts for repeated URLs
// (avatars, emojis, CDN thumbnails) without IPC/fetch/model round-trips.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const CACHE_MAX_SIZE = 5000;
const urlCache = new Map(); // url -> { probs: number[], ts: number }

function cacheUrlGet(url) {
  const hit = urlCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    urlCache.delete(url);
    return null;
  }
  return hit.probs;
}

function cacheUrlSet(url, probs) {
  // Evict oldest entries first (Map preserves insertion order)
  while (urlCache.size >= CACHE_MAX_SIZE) {
    urlCache.delete(urlCache.keys().next().value);
  }
  urlCache.set(url, { probs, ts: Date.now() });
}

let ctxDead = false;
function contextValid() {
  if (ctxDead) return false;
  try {
    if (chrome.runtime?.id) return true;
  } catch {}
  ctxDead = true;
  try { io.disconnect(); } catch {}
  console.warn("[pornblock] extension was reloaded — refresh this page to resume");
  return false;
}

const io = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) consider(e.target);
}, { rootMargin: PROXIMITY + "px" });

let reqCounter = 0;
const failedUrls = new Set(); // per-page dedup: don't re-classify URLs that failed

function isClassifiableUrl(url) {
  if (!url) return false;
  // data: URLs are intentionally accepted: the offscreen document fetches
  // them natively (no CORS), so base64-embedded media is classifiable too.
  // SVGs without intrinsic dimensions can't be decoded by createImageBitmap —
  // in practice they're icons/decorative art. Leave visible, don't classify.
  if (/\.svg($|[?#])/i.test(url)) return false;
  return true;
}

function declaredSize(img) {
  const w = parseInt(img.getAttribute("width"), 10) || 0;
  const h = parseInt(img.getAttribute("height"), 10) || 0;
  return { w, h, known: w > 0 && h > 0 };
}

const observedRoots = new Set();

const FRAME_CADENCE_MS = 3000; // fixed 3s sampling cadence
const GIF_TIMESTAMPS_MS = [0, 1000, 3000]; // GIF frames sampled at t=0/1/3s
const MAX_ACTIVE_SAMPLES = 2; // at most 2 videos sampled concurrently

const mediaWatchers = new Set(); // elements with a live (or stoppable) sampler
const activeSamples = new Set();  // reqIds in flight (bounded by MAX_ACTIVE_SAMPLES)
const sampleQueue = [];          // { reqId, el, rank, job } — queued behind the cap

const mediaRatios = new Map();
const mediaIo = new IntersectionObserver((entries) => {
  for (const e of entries) {
    mediaRatios.set(e.target, { ratio: e.intersectionRatio });
    if (e.isIntersecting) e.target.tagName === "CANVAS" ? startCanvasSampling(e.target) : startSampling(e.target);
    else stopSampling(e.target);
  }
}, { rootMargin: PROXIMITY + "px" });

const bgInflight = new Map(); // url -> Promise<verdict|null>