// PornBlock content script — backgrounds. Loads 5th of 6. Depends on core.js, occlusion.js, discovery.js.
// Provides: BG_SELECTOR, BG_MAX_LAYERS, BG_DATA_MAX_BYTES, extractBgUrls, watchBgEl, bgSettle, bgClassify, bgCaptureBlob, watchBackground.
// CSS background-image discovery on a bounded tag list; first ≤3 url layers classified; fail-closed blur until settled.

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
  el.classList.add("nsfw-pending");
  let open = urls.length, blocked = false;
  for (const url of urls) bgSettle(url).then((verdict) => {
    if (verdict && !blocked && enabled) {
      blocked = true;
      occlude(el, verdict);
      addVerdict(url);
    }
    if (--open === 0 && !blocked) revealMedia(el);
  });
}
