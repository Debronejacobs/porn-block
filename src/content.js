// Content script (document_start): pre-blur candidate images BEFORE they are
// visible, classify via the offscreen document. SFW verdicts reveal the image
// normally; NSFW + NSFL verdicts fully darken it. Fail-closed: on
// classification errors the image stays blurred.
// The model loads once per browser session in the offscreen document.

const MIN_W = 100;
const MIN_H = 100;
const PREBLUR_MIN = 100;
const NSFW_THRESHOLD = 0.48; // user-tuned sweet spot: NSFW sits just under 0.5 so borderline porn doesn't slip through; history 0.5 -> 0.6 (false blocks) -> 0.55 -> 0.48
const NSFL_THRESHOLD = 0.55; // user-tuned: balances misses vs false blocks; history 0.5 -> 0.6 (false blocks) -> 0.55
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

function watch(img) {
  if (img.dataset.nsfwWatch === "done") return;

  const src = img.currentSrc || img.src;

  // A real, classifiable src is present — process it now.
  // Arm the observer FIRST so src attribute changes are caught, even for
  // lazy-loaded images that might swap from a small data: placeholder to a
  // real image after the size gate in consider() rejects the placeholder.
  armSrcObserver(img);

  if (isClassifiableUrl(src)) {
    handleImg(img); // keeps the src observer armed only for a data: payload
    // A small data: src (sent to offscreen, or size-gated like a 1x1
    // placeholder that never reaches the model) may be swapped for the real
    // src later — keep the observer armed so the swap is re-processed. The
    // >DATA_URL_MAX case classifies nothing (consider() marks it done), so
    // it gets no watcher.
    if (src.startsWith("data:") && src.length <= DATA_URL_MAX) {
      img.dataset.nsfwSwapWatch = "1";
    }
    return;
  }

  // No classifiable src yet: lazy-load (empty src, a data: placeholder that
  // gets swapped in later, SPA hydration), or SVG. Don't give up — wait for a
  // classifiable src to appear, then process it. The observer was armed
  // above, BEFORE this guard is set, so even a src that lands immediately is
  // caught (previously the guard came first, so a src arriving later was
  // missed forever on that page).
  if (img.dataset.nsfwWatch === "waiting") return;
  img.dataset.nsfwWatch = "waiting";
}

// The src-attribute observer, serving two states:
//  - "waiting": a classifiable src finally arrived -> handleImg; a data:
//    placeholder stays watched (it may still swap for the real src), a real
//    src disarms the observer.
//  - "nsfwSwapWatch": the element was processed with a small data:
//    placeholder; when a non-data: src replaces it, re-route it (routeImg:
//    a GIF now goes to the frame sampler). Still data: or empty -> still a
//    placeholder, do nothing.
//
// One armed observer per element, tracked in a WeakMap (not a dataset flag):
// handleImg() disarms it for final srcs so ordinary images don't each carry
// an idle MutationObserver forever, and a later swap path can re-arm it.
const srcObservers = new WeakMap(); // img -> its armed src-attribute observer

function disarmSrcObserver(img) {
  const srcMo = srcObservers.get(img);
  if (srcMo) {
    srcMo.disconnect();
    srcObservers.delete(img);
  }
}

function armSrcObserver(img) {
  if (srcObservers.has(img)) return;
  const srcMo = new MutationObserver(() => {
    // This callback runs BEFORE the browser's update-the-image-data
    // microtask, so img.currentSrc is still the OLD value here (empty for a
    // lazy placeholder, or the data: URL a real src is replacing). Decide
    // from the raw attributes (always fresh) whether a source may have
    // arrived, then settle after a microtask and once more on the next
    // frame — by then currentSrc reflects the new source. Both passes are
    // idempotent: the dataset guards make a second decision a no-op.
    const SRC_ATTRS = ["src", "srcset", "data-src", "data-srcset", "data-lazy-src", "data-lazy-srcset"];
    if (!SRC_ATTRS.some((a) => img.getAttribute(a))) return;
    const settle = () => {
      if (!img.isConnected) return;
      const u = img.currentSrc || img.src;
      if (img.dataset.nsfwWatch === "waiting") {
        if (isClassifiableUrl(u)) {
          if (u.startsWith("data:") && u.length <= DATA_URL_MAX) img.dataset.nsfwSwapWatch = "1";
          else disarmSrcObserver(img);
          handleImg(img); // sets nsfwWatch to "done"
        }
        return; // nothing classifiable yet — a later mutation re-settles
      }
      if (img.dataset.nsfwSwapWatch === "1" && u && !u.startsWith("data:")) {
        delete img.dataset.nsfwSwapWatch;
        delete img.dataset.nsfwWatch; // "done" would block re-entry into watch()
        disarmSrcObserver(img);
        routeImg(img);
      }
    };
    queueMicrotask(settle);
    requestAnimationFrame(settle);
  });
  srcMo.observe(img, {
    attributeFilter: ["src", "srcset", "data-src", "data-srcset", "data-lazy-src", "data-lazy-srcset"],
  });
  srcObservers.set(img, srcMo);
}

function handleImg(img) {
  if (img.dataset.nsfwWatch === "done") return;
  img.dataset.nsfwWatch = "done";

  // The src observer exists to catch lazy-load swaps. A data: payload may
  // still be swapped for the real src (keep it armed); any other src is
  // final — release it so normal images don't carry an idle observer.
  const src = img.currentSrc || img.src;
  if (!(src && src.startsWith("data:") && src.length <= DATA_URL_MAX)) {
    disarmSrcObserver(img);
  }

  // Pre-blur before first paint: unknown size, or big enough to matter.
  const { w, h, known } = declaredSize(img);
  if (enabled && contextValid() && (!known || (w >= PREBLUR_MIN && h >= PREBLUR_MIN))) {
    img.classList.add("nsfw-mvp-pending");
  }

  io.observe(img);
  img.addEventListener("load", () => onLoaded(img));
  img.addEventListener("error", () => img.classList.remove("nsfw-mvp-pending"));
  if (img.complete) onLoaded(img);
}

function onLoaded(img) {
  if (!img.isConnected || !enabled || !contextValid()) return;

  // Broken/unloadable in the page itself — nothing to classify.
  if (img.complete && img.naturalWidth === 0) {
    img.classList.remove("nsfw-mvp-pending");
    if (!img.dataset.nsfwClassified) img.dataset.nsfwClassified = img.currentSrc || img.src;
    return;
  }

  // Size is knowable now — release tiny images immediately, no model needed.
  // Tiny images: max(dim1, dim2) < MIN_W (decorative/small, no classification needed)
  if (img.naturalWidth && img.naturalHeight &&
      Math.max(img.naturalWidth, img.naturalHeight) < MIN_W) {
    img.classList.remove("nsfw-mvp-pending");
    if (!img.dataset.nsfwClassified) img.dataset.nsfwClassified = img.currentSrc || img.src;
    return;
  }

  // Keep it blurred until a verdict arrives.
  if (!img.dataset.nsfwOccluded) img.classList.add("nsfw-mvp-pending");

  // Classify now only if near the viewport; otherwise IO will trigger later.
  const r = img.getBoundingClientRect();
  const near = r.top < innerHeight + PROXIMITY && r.bottom > -PROXIMITY &&
               r.left < innerWidth + PROXIMITY && r.right > -PROXIMITY;
  if (near) consider(img);
}

function consider(img) {
  if (!enabled || !contextValid()) return;
  if (img.dataset.nsfwOccluded) return;

  const url = img.currentSrc || img.src;
  if (!url) return;
  // blob: urls are owned by the in-page capture path (watchBlobImg): the
  // offscreen document can't fetch page-scoped blobs, so never send them there.
  if (url.startsWith("blob:")) return;
  if (img.dataset.nsfwClassified === url) return;
  if (!isClassifiableUrl(url)) return;

  // Broken/unloadable in the page itself — nothing to classify
  if (img.complete && img.naturalWidth === 0) {
    img.classList.remove("nsfw-mvp-pending");
    if (!img.dataset.nsfwClassified) img.dataset.nsfwClassified = url;
    return;
  }

  // Size is knowable now — release tiny images immediately, no model needed.
  // Tiny images: max(dim1, dim2) < MIN_W (decorative/small, no classification needed)
  if (img.naturalWidth && img.naturalHeight &&
      Math.max(img.naturalWidth, img.naturalHeight) < MIN_W) {
    img.classList.remove("nsfw-mvp-pending");
    img.dataset.nsfwClassified = url;
    return;
  }


  // data: payloads beyond DATA_URL_MAX aren't worth classifying: leave the
  // image visible (no evidence, no meter) and mark it classified so repeated
  // trips don't spam retries.
  if (url.startsWith("data:") && url.length > DATA_URL_MAX) {
    img.dataset.nsfwClassified = url;
    img.classList.remove("nsfw-mvp-pending"); // release the fail-closed blur
    console.debug("[pornblock] data: payload > DATA_URL_MAX, leaving visible:", url.length + " chars");
    return;
  }

  img.dataset.nsfwClassified = url;
  // Skip URLs that already failed on this page (the 3× mapquest SVG spam)
  if (failedUrls.has(url)) {
    img.classList.remove("nsfw-mvp-pending");
    return;
  }
  img.classList.add("nsfw-mvp-pending");

  const reqId = "r" + ++reqCounter;
  try {
    chrome.runtime.sendMessage({ type: "CLASSIFY_URL", url, reqId })
      .then((res) => {
        if (!res || !res.ok) {
          // Unclassifiable (undecodable, non-image content, fetch failure):
          // Per ARCHITECTURE §5.3 — unclassifiable + low prior ⇒ leave visible.
          // Text priors don't exist yet, so everything is low-prior for now.
          if (res?.unclassifiable) {
            img.classList.remove("nsfw-mvp-pending");
            console.debug("[pornblock] unclassifiable, leaving visible:", url);
          } else {
            console.warn("[pornblock] classify failed:", res?.error || "no response", url);
            img.classList.remove("nsfw-mvp-pending");
          }
          // Dedup: don't re-classify URLs that already failed on this page
          failedUrls.add(url);
          return;
        }
        const [nsfl, nsfw] = res.probs; // order: [NSFL, NSFW, SFW]
        const verdict = verdictFromProbs(res.probs);
        console.log(
          "[pornblock]",
          verdict || "SFW",
          res.ms + "ms",
          { NSFL: nsfl.toFixed(3), NSFW: nsfw.toFixed(3), SFW: res.probs[2].toFixed(3) },
          url
        );
        if (verdict && enabled) occlude(img, verdict);
        else img.classList.remove("nsfw-mvp-pending"); // SFW — render normally
      })
      .catch((e) => {
        console.warn("[pornblock] classify failed:", e?.message || e);
        img.classList.remove("nsfw-mvp-pending"); // offscreen died - don't leave it blurred
      });
  } catch (e) {
    // sendMessage throws synchronously when the context is invalidated
    contextValid();
    revealMedia(img); // terminal path: never leave the fail-closed blur on
  }
}

// Opaque black overlay (defense in depth over the filtered media itself) with
// a hover label so the block is discoverable without leaking content.
function attachIndicator(el, verdict) {
  const indicator = document.createElement("div");
  indicator.className = "nsfw-mvp-indicator";
  indicator.style.cssText = `
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #000;
    color: white;
    font: 500 13px/1.2 system-ui, -apple-system, sans-serif;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    pointer-events: none;
    border-radius: inherit;
    opacity: 0;
    transition: opacity 0.2s ease;
  `;
  indicator.textContent = verdict === "NSFL" ? "BLOCKED" : "SENSITIVE";

  // Ensure the media element is positioned for the absolute indicator
  const computed = getComputedStyle(el);
  if (computed.position === "static") {
    el.style.position = "relative";
  }
  el.style.overflow = "hidden"; // clip indicator to the element's bounds

  el.addEventListener("mouseenter", () => { indicator.style.opacity = "1"; });
  el.addEventListener("mouseleave", () => { indicator.style.opacity = "0"; });
  el.addEventListener("focusin", () => { indicator.style.opacity = "1"; });
  el.addEventListener("focusout", () => { indicator.style.opacity = "0"; });

  el.parentNode.insertBefore(indicator, el.nextSibling);
}

// "Unclassifiable => leave visible": release the fail-closed blur. Every terminal
// path that does NOT occlude (unclassifiable, SFW, fetch/decode failure) must call
// this - otherwise a blurred element is left permanently covered.
function revealMedia(el) { el.classList.remove("nsfw-mvp-pending"); }

// Darken-only block for <img> (static images + GIFs): solid black, no
// pixels, no silhouette, layout-preserving.
function occlude(el, verdict) {
  if (el.dataset.nsfwOccluded) return;
  el.dataset.nsfwOccluded = verdict;
  el.classList.remove("nsfw-mvp-pending");
  el.style.filter = "brightness(0)";
  el.style.transition = "filter 0.2s ease";
  el.style.pointerEvents = "none"; // prevent interaction
  attachIndicator(el, verdict);
}

// FULL block for <video>: the video must not just be darkened — stop playback
// and kill the source so it can't be played or scrubbed. Attributes are saved
// so revealAll() can fully restore playback when the extension is disabled.
function blockMedia(el, verdict) {
  if (el.dataset.nsfwOccluded) return;
  el.dataset.nsfwOccluded = verdict;
  el.classList.remove("nsfw-mvp-pending");

  el.dataset.nsfwBlockSrc = el.getAttribute("src") || "";
  el.dataset.nsfwBlockPoster = el.getAttribute("poster") || "";
  el.dataset.nsfwBlockControls = el.hasAttribute("controls") ? "1" : "";
  el.dataset.nsfwBlockAutoplay = el.hasAttribute("autoplay") ? "1" : "";
  neutralizeMedia(el); // kill playback + audio, and stop the page reviving it

  el.style.filter = "brightness(0)";
  el.style.transition = "filter 0.2s ease";
  el.style.pointerEvents = "none"; // no playing, no scrubbing
  attachIndicator(el, verdict);
}

// Make a <video> unplayable FOR REAL. A one-shot pause()+muted gets overridden
// by the page's own player JS (auto-resume handlers, play() on a held element
// reference, re-created sources) — which is why blocked videos kept making
// sound. So: flush the pipeline, patch play() to reject like a user
// interrupt, lock muted/volume, and re-pause on any playback event. All
// originals are saved so restoreMedia() hands the element back on reveal.
function neutralizeMedia(el) {
  if (el.dataset.nsfwNeutralized) return;
  el.dataset.nsfwNeutralized = "1";
  el._pbPlay = el.play;
  el._pbMuted = el.muted;
  el._pbVolume = el.volume;

  el.muted = true;
  el.volume = 0;
  el.pause();
  el.controls = false;
  el.removeAttribute("src");
  el.removeAttribute("poster");
  el.removeAttribute("preload");
  el.removeAttribute("autoplay");
  try { el.load(); } catch {} // flush the pipeline — media is now gone

  // Page calls to play() reject like a user interrupt and stay paused.
  el.play = function () {
    el.pause();
    return Promise.reject(new DOMException("blocked by pornblock", "AbortError"));
  };
  // Lock the audio state — the page can't unmute or raise volume anymore.
  Object.defineProperty(el, "muted", { configurable: true, get: () => true, set: () => {} });
  Object.defineProperty(el, "volume", { configurable: true, get: () => 0, set: () => {} });
  // Internal autoplay or a forced start is re-paused the instant it happens.
  el.addEventListener("play", () => el.pause());
  el.addEventListener("playing", () => el.pause());
}

// Undo neutralizeMedia — must run BEFORE src/poster are restored in revealAll.
function restoreMedia(el) {
  if (!el.dataset.nsfwNeutralized) return;
  if (el._pbPlay) { el.play = el._pbPlay; delete el._pbPlay; }
  const m = el._pbMuted; delete el.muted; if (m !== undefined) el.muted = m; delete el._pbMuted;
  const v = el._pbVolume; delete el.volume; if (v !== undefined) el.volume = v; delete el._pbVolume;
  delete el.dataset.nsfwNeutralized;
}

function revealAll() {
  for (const r of allRoots()) {
    r.querySelectorAll(".nsfw-mvp-pending").forEach((i) => i.classList.remove("nsfw-mvp-pending"));
    r.querySelectorAll("[data-nsfw-occluded]").forEach((i) => {
      i.style.filter = "";
      i.style.pointerEvents = "";
      i.style.position = "";
      i.style.overflow = "";
      // A full-blocked <video> had its src/poster stripped — restore them so
      // the user can play it again once the extension is disabled.
      if (i.dataset.nsfwBlockSrc !== undefined) {
        restoreMedia(i); // un-patch play()/muted/volume before re-sourcing
        if (i.dataset.nsfwBlockSrc) i.setAttribute("src", i.dataset.nsfwBlockSrc);
        if (i.dataset.nsfwBlockPoster) i.setAttribute("poster", i.dataset.nsfwBlockPoster);
        if (i.dataset.nsfwBlockControls) i.setAttribute("controls", "");
        if (i.dataset.nsfwBlockAutoplay) i.setAttribute("autoplay", "");
        delete i.dataset.nsfwBlockSrc;
        delete i.dataset.nsfwBlockPoster;
        delete i.dataset.nsfwBlockControls;
        delete i.dataset.nsfwBlockAutoplay;
        try { i.load(); } catch {}
      }
      delete i.dataset.nsfwPosterReq;
      delete i.dataset.nsfwOccluded;
    });
    r.querySelectorAll(".nsfw-mvp-occluder").forEach((o) => o.remove());
    r.querySelectorAll(".nsfw-mvp-indicator").forEach((o) => o.remove());
  }
  for (const el of mediaWatchers) {
    stopSampling(el);
    delete el.dataset.nsfwUnclassifiable;
    delete el.dataset.nsfwPosterWait;
  }
}

// Re-arm the sampler when the toggle comes back on (sampling was stopped in
// revealAll); elements that are playing + visible resume on the next tick.
function rearmMedia() {
  for (const el of mediaWatchers) el.tagName === "CANVAS" ? startCanvasSampling(el) : startSampling(el);
}
// Shadow DOM: document-level scans can't see <img>/<video> inside shadow
// roots, and a shadow root may only attach after the host lands (custom-
// element upgrade). Track every observed shadow root so processRoot() and
// revealAll() reach media inside them. Cross-origin shadow roots
// (.shadowRoot is null) are silently skipped; iframes are out of scope.
const observedRoots = new Set();
function allRoots() {
  return [document, ...observedRoots].filter((r) => {
    if (r.isConnected) return true;
    if (r !== document) observedRoots.delete(r); // drop detached shadow trees
    return false;
  });
}

function processRoot(root) {
  root.querySelectorAll("img").forEach(routeImg);
  root.querySelectorAll("canvas").forEach(watchCanvas); // canvas-rendered media (charts, WebGL, photos)
  for (const el of root.querySelectorAll("*")) {
    if (el.shadowRoot) attachShadowRoot(el.shadowRoot);
  }
  root.querySelectorAll(BG_SELECTOR).forEach(watchBgEl); // CSS background-image discovery (bounded tag list)
}

function attachShadowRoot(sr) {
  if (!sr || observedRoots.has(sr)) return;
  observedRoots.add(sr);
  mo.observe(sr, { childList: true, subtree: true });
  processRoot(sr);
}

// Shadow roots can attach after our observer already saw the host
// (connectedCallback / custom-element upgrade): re-check shortly, on both a
// microtask and the next frame, and attach the root as soon as .shadowRoot
// appears. The dataset flag dedupes in-flight checks for the same host.
function checkShadowRoot(el) {
  if (el.dataset.nsfwShadowCheck || !el.isConnected) return;
  el.dataset.nsfwShadowCheck = "1";
  const probe = () => {
    delete el.dataset.nsfwShadowCheck;
    if (el.isConnected && el.shadowRoot) attachShadowRoot(el.shadowRoot);
  };
  queueMicrotask(probe);
  requestAnimationFrame(probe);
}

function routeImg(img) {
  const url = img.currentSrc || img.src;
  // In-page generated (canvas.toBlob / ImageBitmap / MediaRecorder). The
  // offscreen document can't fetch page-scoped blob: URLs, so route it to
  // the in-page capture path instead of the offscreen URL classifier.
  if (url && url.startsWith("blob:")) {
    watchBlobImg(img);
    return;
  }
  // Animated media (GIF / WebP / APNG) is sampled frame-by-frame by the media
  // sampler; static images keep the existing URL-classification path.
  // Extensionless / content-type-only animated GIFs can't be detected from the
  // URL - they fall through to the static path and classify frame 1 (best effort).
  if (url && !url.startsWith("data:") && ANIMATED_RE.test(url)) watchMedia(img);
  else watch(img);
}

function sweep() {
  processRoot(document);
}

// ---- Video / GIF frame sampler ----------------------------------------
// Element-feed only: sampled frames go to the SAME offscreen vision session
// and produce a per-element verdict that occludes *that element*; the page
// and its other content stay alive. No page-level rate meter, no text
// priors, no escalation. Fixed 3s cadence, at most 2 videos sampled
// concurrently, most-visible first. Unclassifiable (tainted canvas,
// undecodable source) ⇒ leave visible, never evidence, never retry.

const FRAME_CADENCE_MS = 3000; // fixed 3s sampling cadence
const GIF_TIMESTAMPS_MS = [0, 1000, 3000]; // GIF frames sampled at t=0/1/3s
const MAX_ACTIVE_SAMPLES = 2; // at most 2 videos sampled concurrently

const mediaWatchers = new Set(); // elements with a live (or stoppable) sampler
const activeSamples = new Set();  // reqIds in flight (bounded by MAX_ACTIVE_SAMPLES)
const sampleQueue = [];          // { reqId, el, rank, job } — queued behind the cap

function stopSampling(el) {
  if (el.dataset.nsfwSampleTimer) {
    clearInterval(Number(el.dataset.nsfwSampleTimer));
    delete el.dataset.nsfwSampleTimer;
  }
  // Clear the in-flight marker unconditionally. For a QUEUED (not yet sent)
  // job the reqId is not in activeSamples, so a conditional delete left the
  // marker on the element forever — sampleEligible() then rejected it
  // permanently after it re-entered the viewport. An in-flight response is
  // dropped anyway by send()'s superseded-marker check, so in-flight
  // behavior is unchanged.
  const wasInFlight = !!el.dataset.nsfwSampleReq && activeSamples.delete(el.dataset.nsfwSampleReq);
  delete el.dataset.nsfwSampleReq;
  if (wasInFlight) pumpSamples();
  const qi = sampleQueue.findIndex((q) => q.el === el);
  if (qi !== -1) sampleQueue.splice(qi, 1);
}

function sampleEligible(el) {
  if (!el.isConnected || !enabled || !contextValid()) return false;
  if (el.dataset.nsfwOccluded) return false;         // already darkened — done
  if (el.dataset.nsfwUnclassifiable) return false;  // tainted / undecodable — leave visible
  if (el.dataset.nsfwSampleReq) return false;       // a sample is in flight
  if (el.dataset.nsfwBlobWatch) return false;       // one-shot blob capture - never cadence-sample
  return true;
}

// One-shot current-frame capture for a PAUSED video with no classifiable
// poster. Called from startSampling (discovery, canplay, pause) — and from
// the sampler tick as a safety net — so a video whose frame only becomes
// decodable AFTER discovery (or that pauses mid-playback) still gets its
// current frame classified once.
function oneShotPausedFrame(el) {
  if (el.readyState < 2) return;                // no decodable frame yet — canplay/tick retries
  if (el.dataset.nsfwPosterReq) return;         // the poster path is classifying
  if (el.dataset.nsfwPausedFrame) return;       // one-shot already done
  if (el.poster && isClassifiableUrl(el.poster)) return; // poster owns the unplayed signal
  try {
    const dataUrl = drawFrame(el);
    const reqId = "f" + ++reqCounter;
    el.dataset.nsfwSampleReq = reqId;
    el.dataset.nsfwPausedFrame = "1";
    sendSample({
      type: "CLASSIFY_FRAME",
      reqId,
      videoId: el.id || reqId,
      kind: "video",
      dataUrl,
      ts: Math.round(performance.now()),
    }, el, reqId, () => { delete el.dataset.nsfwSampleReq; });
  } catch (e) {
    if (e instanceof DOMException && e.name === "SecurityError") {
      el.dataset.nsfwUnclassifiable = "1"; // cross-origin tainted
      console.debug("[pornblock] unclassifiable: cross-origin tainted <video>, leaving visible");
      revealMedia(el);
      stopSampling(el);
    } else {
      console.warn("[pornblock] frame capture failed:", e?.message || e);
    }
  }
}

function startSampling(el) {
  if (!sampleEligible(el)) return;
  if (el.dataset.nsfwSampleTimer) return;
  const r = el.getBoundingClientRect();
  if (Math.max(r.width, r.height) < MIN_W) {
    // Tiny on screen: nothing worth sampling. An animated <img> was given
    // the fail-closed pending blur by watchMedia() — release it here, or
    // that blur could never be removed (the sampler is that element's only
    // classification path; consider() never runs on the animated route).
    // Videos/canvases are not pre-blurred on this path, so a plain skip is
    // correct for them.
    if (el.tagName === "IMG") {
      revealMedia(el);
      if (!el.dataset.nsfwClassified) el.dataset.nsfwClassified = el.currentSrc || el.src;
    }
    return;
  }
  // Gate the paused one-shot with viewport proximity: only run when near.
  // If not near: mediaIo re-triggers startSampling on scroll, and the
  // canplay listener re-runs it when a frame becomes decodable.
  const near = r.top < innerHeight + PROXIMITY && r.bottom > -PROXIMITY &&
               r.left < innerWidth + PROXIMITY && r.right > -PROXIMITY;
  if (el.tagName === "VIDEO" && el.paused) {
    if (near) oneShotPausedFrame(el);
    return; // paused: no interval — canplay / mediaIo / the pause handler re-trigger
  }
  el.dataset.nsfwSampleTimer = String(setInterval(() => {
    if (!el.isConnected) { stopSampling(el); return; } // removed from the page
    if (el.dataset.nsfwOccluded) { stopSampling(el); return; }
    if (!sampleEligible(el)) return; // unclassifiable / in flight — tick skipped
    if (el.tagName === "VIDEO" && el.paused) {
      oneShotPausedFrame(el); // safety net: capture the current frame once
      return;
    }
    if (el.tagName === "VIDEO" && el.readyState < 2) return; // playing but no decodable frame yet
    const kind = el.tagName === "VIDEO" ? "video" : "gif";
    const ts = kind === "gif"
      ? GIF_TIMESTAMPS_MS[(Number(el.dataset.nsfwGifTick) || 0) % GIF_TIMESTAMPS_MS.length]
      : Math.round(performance.now());
    const finish = (dataUrl) => {
      if (!dataUrl || !sampleEligible(el)) return;
      const reqId = "f" + ++reqCounter;
      el.dataset.nsfwSampleReq = reqId;
      sendSample({
        type: "CLASSIFY_FRAME",
        reqId,
        videoId: el.id || reqId,
        kind,
        dataUrl,
        ts,
      }, el, reqId, () => { delete el.dataset.nsfwSampleReq; });
    };
    if (kind === "video") {
      try {
        finish(drawFrame(el)); // throws SecurityError on a cross-origin tainted canvas
      } catch (e) {
        if (e instanceof DOMException && e.name === "SecurityError") {
          el.dataset.nsfwUnclassifiable = "1"; // leave visible, never retry this source
          console.debug("[pornblock] unclassifiable: cross-origin tainted <video>, leaving visible");
          revealMedia(el);
          stopSampling(el);
        } else {
          console.warn("[pornblock] frame capture failed:", e?.message || e);
        }
      }
    } else {
      // Animated media: sample frames at t=0/1/3s via ImageDecoder; the pending
      // blur keeps the element covered until a verdict lands.
      gifFrame(el, ts).then(({ dataUrl, frames }) => {
        finish(dataUrl);
        if (frames === 1 && el.dataset.nsfwSampleTimer) {
          // Static (single-frame webp/apng/gif): one sample is enough - stop
          // re-sampling the same frame. The in-flight sample still resolves.
          clearInterval(Number(el.dataset.nsfwSampleTimer));
          delete el.dataset.nsfwSampleTimer;
        }
      }, (e) => {
        if (e && e.pbFetchBlocked) {
          // Cross-origin: the in-page fetch is origin-bound (CORS). Fall back to
          // the offscreen URL path (host permissions, no CORS), which decodes +
          // classifies frame 1. consider() owns the verdict + the pending class.
          stopSampling(el);
          consider(el);
        } else {
          // Tainted canvas (SecurityError) or undecodable source:
          // unclassifiable => leave visible (reveal), stop.
          el.dataset.nsfwUnclassifiable = "1";
          console.debug("[pornblock] unclassifiable media, leaving visible:", e?.message || e);
          revealMedia(el);
          stopSampling(el);
        }
      });
      el.dataset.nsfwGifTick = String((Number(el.dataset.nsfwGifTick) || 0) + 1);
    }
  }, FRAME_CADENCE_MS));
}

// Capture a frame at ≤2048px on the longest side (same cap as the blob/bg
// capture paths) — a 4K source would otherwise turn into a multi-MB JPEG
// dataURL on every 3s tick.
function drawFrame(video) {
  const w = video.videoWidth || video.clientWidth || MIN_W;
  const h = video.videoHeight || video.clientHeight || MIN_H;
  const scale = Math.min(1, 2048 / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  c.getContext("2d").drawImage(video, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.8); // throws SecurityError on a tainted canvas
}

async function gifFrame(img, tMs) {
  const url = img.currentSrc || img.src;
  if (!url || url.startsWith("data:")) throw new Error("no media source to decode");
  let buf;
  try {
    buf = await (await fetch(url)).arrayBuffer();
  } catch (e) {
    // CORS / network: an in-page fetch is origin-bound. The <img> itself still
    // loads cross-origin, so this is a sampler limit, not a bad source - tag it
    // so the caller falls back to the offscreen URL path.
    const err = new Error("media fetch blocked (CORS/network): " + (e?.message || e));
    err.pbFetchBlocked = true;
    throw err;
  }
  const decoder = new ImageDecoder({ data: buf });
  try {
    const track = decoder.tracks()[0];
    if (!track || !track.canDecodeFrame(0)) throw new Error("undecodable media source");
    const frames = track.length;
    let d = null;
    for (let i = 0; i < frames; i++) {
      d = await track.decode(i);
      if (d.timestamp >= tMs) break;
    }
    if (!d) d = await track.decode(0);
    const c = document.createElement("canvas");
    c.width = d.image.width;
    c.height = d.image.height;
    c.getContext("2d").drawImage(d.image, 0, 0);
    return { dataUrl: c.toDataURL("image/jpeg", 0.8), frames };
  } finally {
    decoder.close();
  }
}

// ---- Canvas sampling -----------------------------------------------------
// Media rendered into <canvas> (charts, canvas-rendered photos, WebGL) is
// never seen by the URL/img scans; the element already HOLDS its pixels, so
// toDataURL("image/jpeg") reads them in-page. A 2D canvas is untainted
// unless the page drew cross-origin content without CORS (then toDataURL
// throws SecurityError -> unclassifiable, leave visible, never retry). A
// WebGL canvas without preserveDrawingBuffer may read back a CLEARED buffer
// from outside the page's frame: a blank frame classifies SFW - best-effort,
// no false blocks, may miss. Like video-without-poster: no pending
// pre-blur; detection without blur, same cadence + static-dedup.

function watchCanvas(el) {
  if (el.dataset.nsfwCanvasWatch) return;
  // Size gate: small on both axes = decorative canvas - no blur, no watch.
  const r = el.getBoundingClientRect();
  if (r.width < MIN_W && r.height < MIN_H) return;
  el.dataset.nsfwCanvasWatch = "1";
  mediaWatchers.add(el); // revealAll/rearmMedia manage it, like other media
  mediaIo.observe(el);    // visibility ranking, same as other media
  startCanvasSampling(el);
}

// Tiny FNV-style string hash for static-frame dedup keys. A collision only
// skips one tick (the next differing frame hashes differently), so a
// cryptographic hash isn't needed here.
function strHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return String(h);
}

// Capture a canvas at ≤2048px on the longest side (same cap as drawFrame and
// the blob/bg paths) and return the JPEG dataURL. Throws SecurityError on a
// tainted canvas.
function captureCanvas(el) {
  const w = el.width || MIN_W;
  const h = el.height || MIN_H;
  const scale = Math.min(1, 2048 / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  c.getContext("2d").drawImage(el, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

function startCanvasSampling(el) {
  if (!sampleEligible(el)) return;
  if (el.dataset.nsfwSampleTimer) return;
  el.dataset.nsfwSampleTimer = String(setInterval(() => {
    if (!el.isConnected) { stopSampling(el); return; } // removed from the page
    if (el.dataset.nsfwOccluded) { stopSampling(el); return; } // already darkened - done
    if (!sampleEligible(el)) return; // unclassifiable / in flight - tick skipped
    // Tainted 2D canvas -> SecurityError; a WebGL canvas without
    // preserveDrawingBuffer may hand back a CLEARED buffer (blank frame
    // classifies SFW - best-effort, no false block, may miss).
    let dataUrl;
    try {
      dataUrl = captureCanvas(el);
    } catch (e) {
      if (e instanceof DOMException && e.name === "SecurityError") {
        el.dataset.nsfwUnclassifiable = "1"; // leave visible, never retry
        console.debug("[pornblock] unclassifiable: tainted <canvas>, leaving visible");
        revealMedia(el);
        stopSampling(el);
      } else {
        console.warn("[pornblock] canvas capture failed:", e?.message || e);
      }
      return;
    }
    // Static-dedup: an unchanged canvas must not spam inference every tick.
    // Store a short hash, not the dataURL itself — a multi-MB value would
    // bloat the element (dataset values serialize into the DOM).
    const h = strHash(dataUrl);
    if (el.dataset.nsfwCanvasLast === h) return;
    el.dataset.nsfwCanvasLast = h;
    const reqId = "f" + ++reqCounter;
    el.dataset.nsfwSampleReq = reqId;
    sendSample({
      type: "CLASSIFY_FRAME",
      reqId,
      videoId: el.id || reqId,
      kind: "canvas",
      dataUrl,
      ts: Math.round(performance.now()),
    }, el, reqId, () => { delete el.dataset.nsfwSampleReq; });
  }, FRAME_CADENCE_MS));
}

function sendSample(msg, el, reqId, onDone) {
  // Most-visible first: rank = intersection ratio x on-screen area.
  let ratio = 1; // not observed yet — assume visible; mediaIo corrects it next entry
  try { ratio = mediaRatios.get(el)?.ratio || ratio; } catch {}
  const r = el.getBoundingClientRect();
  const rank = ratio * (r.width * r.height);

  const job = {
    reqId, el, rank,
    complete() {
      if (activeSamples.delete(reqId)) pumpSamples();
      onDone?.();
    },
    send() {
      if (el.dataset.nsfwSampleReq !== reqId) { job.complete(); return; } // superseded / stopped
      try {
        chrome.runtime.sendMessage(msg).then((res) => {
          if (res?.ok) {
            const [nsfl, nsfw] = res.probs; // order: [NSFL, NSFW, SFW]
            const verdict = verdictFromProbs(res.probs);
            console.log("[pornblock]", verdict || "SFW", res.ms + "ms",
              { NSFL: nsfl.toFixed(3), NSFW: nsfw.toFixed(3), SFW: res.probs[2].toFixed(3) },
              "frame", el.tagName, msg.kind);
            if (verdict) {
              // A verdict that lands after the user disabled the extension
              // must not re-block what revealAll() just restored.
              if (enabled) {
                if (el.tagName === "VIDEO") blockMedia(el, verdict); // fully kill the video
                else occlude(el, verdict);                            // darken img/gif
              }
              stopSampling(el);
            }
            else el.classList.remove("nsfw-mvp-pending"); // SFW — stay visible, keep sampling
          } else if (res?.unclassifiable) {
            // Undecodable on the offscreen side: leave visible, never retry.
            el.dataset.nsfwUnclassifiable = "1";
            revealMedia(el);
            console.debug("[pornblock] unclassifiable frame, leaving visible");
            stopSampling(el);
          } else {
            console.warn("[pornblock] frame classify failed:", res?.error || "no response");
            revealMedia(el); // no evidence, no meter - keep the element visible
            stopSampling(el);
          }
          job.complete();
        }, (e) => {
          if (String(e?.message || e).includes("Extension context invalidated")) {
            contextValid();
          } else {
            console.warn("[pornblock] frame classify failed:", e?.message || e);
            revealMedia(el); // no verdict - don't leave it blurred
            stopSampling(el);
          }
          job.complete();
        });
      } catch (e) {
        // sendMessage throws synchronously when the context is invalidated
        contextValid();
        job.complete();
      }
    },
  };

  if (activeSamples.size < MAX_ACTIVE_SAMPLES) {
    activeSamples.add(reqId);
    job.send();
  } else {
    sampleQueue.push(job);
    sampleQueue.sort((a, b) => b.rank - a.rank); // most-visible first
  }
}

function pumpSamples() {
  while (activeSamples.size < MAX_ACTIVE_SAMPLES && sampleQueue.length > 0) {
    const job = sampleQueue.shift();
    if (!job.el.isConnected || job.el.dataset.nsfwOccluded || job.el.dataset.nsfwUnclassifiable) {
      job.complete(); // terminal element: run the onDone bookkeeping, don't drop silently
      continue;
    }
    activeSamples.add(job.reqId);
    job.send();
  }
}

// Separate observer so the sampler knows when media enters/leaves the
// viewport (and their ratios, for the most-visible-first ranking).
const mediaRatios = new Map();
const mediaIo = new IntersectionObserver((entries) => {
  for (const e of entries) {
    mediaRatios.set(e.target, { ratio: e.intersectionRatio });
    if (e.isIntersecting) e.target.tagName === "CANVAS" ? startCanvasSampling(e.target) : startSampling(e.target);
    else stopSampling(e.target);
  }
}, { rootMargin: PROXIMITY + "px" });

// A <video>'s poster is often an NSFW preview shown while the video hasn't
// played — and cross-origin <video> sources taint the canvas, so frame
// sampling can't classify them at all. The poster is a plain image URL:
// classify it through the offscreen fetch path (no canvas, cross-origin OK).
// NSFW poster => block the video immediately, without waiting for it to
// play. Posters are often set AFTER the element is inserted (lazy players),
// so if there isn't one yet we wait for it rather than giving up.
function watchPoster(video) {
  const url = video.poster;
  if (isClassifiableUrl(url)) {
    classifyPoster(video, url);
    return;
  }
  if (video.dataset.nsfwPosterWait) return; // already waiting for a poster
  video.dataset.nsfwPosterWait = "1";
  const posterMo = new MutationObserver(() => {
    if (video.dataset.nsfwPosterWait !== "1") return;
    const u = video.poster;
    if (isClassifiableUrl(u)) {
      delete video.dataset.nsfwPosterWait;
      posterMo.disconnect();
      classifyPoster(video, u);
    }
  });
  posterMo.observe(video, { attributeFilter: ["poster", "src"] });
}

// Classify a concrete poster URL (offscreen fetch path) and block the video
// on a NSFW/NSFL verdict.
function classifyPoster(video, url) {
  if (video.dataset.nsfwPosterReq) return;
  video.classList.add("nsfw-mvp-pending"); // fail-closed: blur until verdict
  const reqId = "p" + ++reqCounter;
  video.dataset.nsfwPosterReq = reqId;
  try {
    chrome.runtime.sendMessage({ type: "CLASSIFY_URL", url, reqId })
      .then((res) => {
        delete video.dataset.nsfwPosterReq;
        if (!res || !res.ok) {
          if (res?.unclassifiable)
            console.debug("[pornblock] poster unclassifiable, leaving visible:", url);
          video.classList.remove("nsfw-mvp-pending");
          return;
        }
        const verdict = verdictFromProbs(res.probs);
        console.log("[pornblock]", verdict || "SFW", res.ms + "ms", "poster", url);
        if (verdict && enabled) blockMedia(video, verdict);
        else video.classList.remove("nsfw-mvp-pending"); // SFW poster — reveal
      })
      .catch((e) => {
        console.warn("[pornblock] poster classify failed:", e?.message || e);
        delete video.dataset.nsfwPosterReq;
        video.classList.remove("nsfw-mvp-pending");
      });
  } catch (e) {
    contextValid();
    delete video.dataset.nsfwPosterReq;
    video.classList.remove("nsfw-mvp-pending");
  }
}

function watchMedia(el) {
  if (el.dataset.nsfwWatchMedia) return;
  el.dataset.nsfwWatchMedia = "1";
  mediaWatchers.add(el);
  if (el.tagName === "IMG") {
    // Animated media (gif/webp/apng) - everything else goes through the URL path.
    const url = el.currentSrc || el.src;
    if (!url || url.startsWith("data:") || !ANIMATED_RE.test(url)) {
      mediaWatchers.delete(el);
      return;
    }
    el.classList.add("nsfw-mvp-pending"); // blur while undetermined, like images
  }
  el.addEventListener("play", () => startSampling(el));
  // Pause: stop the playing cadence, then re-arm so the one-shot current-
  // frame capture runs for the paused state (near-viewport only).
  el.addEventListener("pause", () => { stopSampling(el); startSampling(el); });
  // A paused video's frame may only become decodable after discovery —
  // retry the one-shot when it does.
  el.addEventListener("canplay", () => startSampling(el));
  el.addEventListener("ended", () => stopSampling(el));
  mediaIo.observe(el);
  if (el.tagName === "VIDEO") watchPoster(el); // NSFW posters block even unplayed
  startSampling(el); // already playing + visible: start on the 3s cadence now
}
// One-shot in-page capture for <img src="blob:...">. Offscreen can't fetch
// page-scoped blob: URLs, so the image itself is the decoder: wait for
// decode(), draw to a canvas, ship the JPEG as CLASSIFY_FRAME. The in-page
// canvas is untainted for same-origin content; cross-origin content baked
// into a blob taints it -> toDataURL throws SecurityError -> unclassifiable,
// leave visible. No timers, no re-sampling: a blob animated-GIF is captured
// as ONE frame (acceptable) - that's why there is no nsfwSampleTimer.
// mediaWatchers keeps revealAll()/rearmMedia() consistent with other media;
// stopSampling on a no-timer element is a safe no-op here.
async function watchBlobImg(img) {
  if (img.dataset.nsfwBlobWatch) return;
  img.dataset.nsfwBlobWatch = "1";
  mediaWatchers.add(img);
  img.classList.add("nsfw-mvp-pending"); // fail-closed until the verdict lands

  let w = img.naturalWidth, h = img.naturalHeight;
  try { await img.decode?.(); } catch {}
  w = img.naturalWidth; h = img.naturalHeight;
  // Undecodable or decorative-size: nothing to classify - leave visible.
  if (Math.max(w, h) < MIN_W) {
    revealMedia(img);
    mediaWatchers.delete(img);
    return;
  }

  // Cap the longest side at 2048px - downscale, don't upscale.
  const maxSide = 2048;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const c = document.createElement("canvas");
  c.width = cw;
  c.height = ch;
  const cx = c.getContext("2d");
  let dataUrl;
  try {
    cx.drawImage(img, 0, 0, cw, ch);
    dataUrl = c.toDataURL("image/jpeg", 0.8); // throws SecurityError if tainted
  } catch (e) {
    // ANY capture failure means "no pixels" - a tainted canvas (SecurityError)
    // or a broken canvas API (getContext null, drawImage TypeError, ...).
    // Either way: unclassifiable, leave visible. Never block on it and never
    // reject - watchBlobImg runs fire-and-forget from routeImg.
    img.dataset.nsfwUnclassifiable = "1";
    revealMedia(img); // never block on a capture error - leave it visible
    if (e instanceof DOMException && e.name === "SecurityError") {
      console.debug("[pornblock] unclassifiable blob image (tainted), leaving visible:", img.currentSrc || img.src);
    } else {
      console.warn("[pornblock] blob image capture failed, leaving visible:", e?.message || e);
    }
    stopSampling(img);
    return;
  }

  const reqId = "b" + ++reqCounter;
  // In-flight marker (frame-sampler convention): sendSample() drops the
  // message unless el.dataset.nsfwSampleReq === reqId; stopSampling()
  // (revealAll / verdict branch) clears it and releases the activeSamples slot.
  img.dataset.nsfwSampleReq = reqId;
  sendSample({
    type: "CLASSIFY_FRAME",
    reqId,
    videoId: img.id || reqId,
    kind: "blobimg",
    dataUrl,
  }, img, reqId, () => { delete img.dataset.nsfwSampleReq; });
  // Verdict handling lives in sendSample(): verdict -> occlude(img, verdict)
  // (IMG branch), SFW -> pending removed, unclassifiable/failed ->
  // revealMedia + stopSampling.
}
// ---- CSS background-image discovery + classification ------------------
// Elements whose CSS background-image carries a URL are never found by the
// <img>/<video> scans, but modern sites put hero images and thumbnails on
// plain divs/sections. Same verdict rule, same fail-closed blur: a verdict
// on ANY layer occludes the element. Out of scope by design: style/class
// toggles that switch a background AFTER discovery, and iframes.
const BG_SELECTOR = "div,section,article,main,aside,header,footer,figure,nav,li,a";
const BG_MAX_LAYERS = 3; // cap: most real backgrounds are 1 layer (url + gradient); classify the first 3 url layers only
const BG_DATA_MAX_BYTES = 4_000_000; // data: layers above this are skipped: MBs of embedded payload are decorative noise, not a classify target

// Extract the classifiable url() layers from a computed backgroundImage:
// strip surrounding quotes, keep http:/https:/data:/blob: only (about:/
// file:/relative can't be fetched offscreen), drop >4MB data: payloads,
// cap at BG_MAX_LAYERS.
function extractBgUrls(bg) {
  const urls = [];
  for (const m of bg.matchAll(/url\(([^)]+)\)/g)) {
    const u = m[1].trim().replace(/^['"]|['"]$/g, "");
    if (!u.startsWith("http:") && !u.startsWith("https:") &&
        !u.startsWith("data:") && !u.startsWith("blob:")) continue;
    if (u.startsWith("data:") && u.length > BG_DATA_MAX_BYTES) continue;
    urls.push(u);
    if (urls.length === BG_MAX_LAYERS) break;
  }
  return urls;
}

function watchBgEl(el) {
  if (el.dataset.nsfwBgWatch) return;
  // getComputedStyle + getBoundingClientRect force style/layout — this runs
  // once per discovered element; the guard above makes re-sweeps cheap.
  const bg = getComputedStyle(el).backgroundImage;
  if (bg === "none") return; // nothing to do; stay unguarded so a later re-sweep is still cheap
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return; // not laid out yet (document_start); the DOMContentLoaded sweep catches it
  if (rect.width < MIN_W && rect.height < MIN_H) return; // tiny decorative background (a banner may be wide AND short — gate on both)
  const urls = extractBgUrls(bg);
  if (urls.length === 0) {
    el.dataset.nsfwBgWatch = "1"; // guard: the background carries nothing classifiable — no blur, no re-scan
    return;
  }
  el.dataset.nsfwBgWatch = "1"; // guard: a re-sweep must not re-discover this background
  watchBackground(el, urls);
}

// URL-level dedup shared across elements: the same CDN URL on 50 thumbnails
// is ONE offscreen request; each element applies the verdict to itself.
// Entries are cleared when the promise settles so a later identical URL is
// re-requested (one-shot per URL, no timers).
const bgInflight = new Map(); // url -> Promise<verdict|null>

function bgSettle(url) {
  let p = bgInflight.get(url);
  if (!p) {
    p = bgClassify(url);
    bgInflight.set(url, p);
    p.finally(() => { if (bgInflight.get(url) === p) bgInflight.delete(url); });
  }
  return p;
}

// One-shot per URL. http/https/data: go through the offscreen CLASSIFY_URL
// path (offscreen fetch handles data: natively); blob: is captured in-page
// (offscreen can't fetch page-scoped blobs) and ships as CLASSIFY_FRAME.
// Resolves to the verdict (NSFW/NSFL) or null (SFW / unclassifiable / failure).
function bgClassify(url) {
  if (url.startsWith("blob:")) return bgCaptureBlob(url);
  const reqId = "bg" + ++reqCounter;
  let sent;
  try {
    sent = chrome.runtime.sendMessage({ type: "CLASSIFY_URL", url, reqId });
  } catch (e) {
    contextValid(); // context invalidated — treat as unclassifiable
    return Promise.resolve(null);
  }
  return sent.then((res) => {
    if (!res || !res.ok) {
      if (res?.unclassifiable) console.debug("[pornblock] bg url unclassifiable, leaving visible:", url);
      else console.warn("[pornblock] bg url classify failed:", res?.error || "no response", url);
      if (/^https?:/.test(url)) failedUrls.add(url); // dedup: don't re-request this URL on the page
      return null;
    }
    const verdict = verdictFromProbs(res.probs);
    console.log("[pornblock]", verdict || "SFW", res.ms + "ms", "bg", url);
    return verdict;
  }).catch((e) => {
    console.warn("[pornblock] bg url classify failed:", e?.message || e);
    if (/^https?:/.test(url)) failedUrls.add(url);
    return null;
  });
}

// In-page blob capture: offscreen can't fetch page-scoped blob: URLs, so the
// blob's Image is the decoder (same pattern as watchBlobImg, canvas capped
// to 2048px longest side). toDataURL ships the JPEG as CLASSIFY_FRAME with
// kind:"bg" via a DIRECT chrome.runtime.sendMessage — not sendSample(): the
// sampler-queue machinery (activeSamples cap, nsfwSampleReq convention,
// timers) exists for 3s re-sampling; backgrounds are one-shot. Tainted
// capture (SecurityError) or decode failure => unclassifiable for this URL.
function bgCaptureBlob(url) {
  return new Promise((resolve) => {
    const im = new Image();
    im.src = url;
    const capture = () => {
      const w = im.naturalWidth, h = im.naturalHeight;
      // Cap the longest side at 2048px - downscale, don't upscale.
      const maxSide = 2048;
      const scale = Math.min(1, maxSide / Math.max(w, h));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(w * scale));
      c.height = Math.max(1, Math.round(h * scale));
      const cx = c.getContext("2d");
      cx.drawImage(im, 0, 0, c.width, c.height);
      const dataUrl = c.toDataURL("image/jpeg", 0.8); // throws SecurityError if tainted
      const reqId = "bg" + ++reqCounter;
      chrome.runtime.sendMessage({ type: "CLASSIFY_FRAME", reqId, videoId: reqId, kind: "bg", dataUrl })
        .then((res) => {
          if (!res || !res.ok) {
            if (res?.unclassifiable) console.debug("[pornblock] bg frame unclassifiable, leaving visible:", url);
            else console.warn("[pornblock] bg frame classify failed:", res?.error || "no response");
            resolve(null);
            return;
          }
          const verdict = verdictFromProbs(res.probs);
          console.log("[pornblock]", verdict || "SFW", res.ms + "ms", "bg", url);
          resolve(verdict);
        })
        .catch((e) => {
          console.warn("[pornblock] bg frame classify failed:", e?.message || e);
          resolve(null);
        });
    };
    const onFail = (e) => {
      if (e instanceof DOMException && e.name === "SecurityError")
        console.debug("[pornblock] unclassifiable blob background (tainted), leaving visible:", url);
      else
        console.warn("[pornblock] blob background capture failed, leaving visible:", e?.message || e);
      resolve(null);
    };
    // capture() runs as the success handler: a SYNC throw inside it (tainted
    // toDataURL SecurityError, or a broken canvas API) would otherwise reject
    // that promise unhandled — and skip this function's final resolve, leaving
    // the URL unsettled and the element blurred forever. Route it through
    // onFail instead.
    (im.decode ? im.decode() : Promise.resolve()).then(() => {
      try {
        capture();
      } catch (e) {
        onFail(e);
      }
    }, onFail);
  });
}

// Fail-closed: blur the element until every URL layer has settled. Any
// NSFW/NSFL verdict occludes it; SFW / unclassifiable layers just count;
// when the last settles unblocked -> revealMedia() leaves it visible. The
// `enabled` guard mirrors sendSample(): a late verdict after revealAll()
// (extension disabled) must not re-occlude restored elements.
function watchBackground(el, urls) {
  el.classList.add("nsfw-mvp-pending");
  let open = urls.length, blocked = false;
  for (const url of urls) bgSettle(url).then((verdict) => {
    if (verdict && !blocked && enabled) {
      blocked = true;
      occlude(el, verdict);
    }
    if (--open === 0 && !blocked) revealMedia(el);
  });
}


// At document_start documentElement may not exist yet; observing `document`
// still catches the <html> element when it is created.
const mo = new MutationObserver((muts) => {
  for (const m of muts) {
    for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.tagName === "IMG") routeImg(n);
      else if (n.tagName === "VIDEO") watchMedia(n);
      else if (n.tagName === "CANVAS") watchCanvas(n);
      n.querySelectorAll?.("img").forEach(routeImg);
      n.querySelectorAll?.("video").forEach(watchMedia);
      n.querySelectorAll?.("canvas").forEach(watchCanvas);
      // CSS background-image discovery: the added node itself (if it
      // matches the tag list) plus its subtree; the nsfwBgWatch guard makes
      // repeated sweeps/inserts safe.
      if (n.matches?.(BG_SELECTOR)) watchBgEl(n);
      n.querySelectorAll?.(BG_SELECTOR).forEach(watchBgEl);
      checkShadowRoot(n);
      // A shadow host may already carry an attached shadowRoot when inserted
      // (SPA append, element upgrade): pick up its media now. checkShadowRoot
      // covers n itself; this scoped scan covers its descendants.
      n.querySelectorAll?.("*").forEach((el) => {
        if (el.shadowRoot) attachShadowRoot(el.shadowRoot);
      });
    }
  }
});
if (document.documentElement) {
  mo.observe(document.documentElement, { childList: true, subtree: true });
} else {
  mo.observe(document, { childList: true, subtree: true });
}

sweep();
document.addEventListener("DOMContentLoaded", sweep, { once: true });

console.log("[pornblock] content script loaded (pre-blur + darken-on-verdict)");
