// PornBlock content script — discovery. Loads 3rd of 6. Depends on core.js, occlusion.js.
// Provides: watch, armSrcObserver, handleImg, onLoaded, consider, allRoots, processRoot, attachShadowRoot, checkShadowRoot, routeImg, sweep.
// Routes <img> to URL-path; <video>/<canvas> to sampler; blob: images to blob capture; CSS backgrounds to backgrounds module.
const pendingTimeouts = new Map(); // img element -> timeout id (10s unblur for below-viewport images)

function watch(img) {
  if (img.dataset.nsfwWatch === "done") return;

  const src = img.currentSrc || img.src;

  // A real, classifiable src is present — process it now.
  // Arm the observer FIRST so src attribute changes are caught, even for
  // lazy-loaded images that might swap from a small data: placeholder to a
  // real image after the size gate in consider() rejects the placeholder.
  armSrcObserver(img);

  if (isClassifiableUrl(src)) {
    handleImg(img);
    // A small data: src (sent to offscreen, or size-gated like a 1x1
    // placeholder that never reaches the model) may be swapped for the real
    // src later — arm the src observer so the swap is re-processed. The
    // >DATA_URL_MAX case classifies nothing (consider() marks it done), so
    // it gets no watcher.
    if (src.startsWith("data:") && src.length <= DATA_URL_MAX) {
      img.dataset.nsfwSwapWatch = "1";
      armSrcObserver(img);
    }
    return;
  }

  // No classifiable src yet: lazy-load (empty src, a data: placeholder that
  // gets swapped in later, SPA hydration), or SVG. Don't give up — wait for a
  // classifiable src to appear, then process it. Arm the observer FIRST so
  // any src change (even immediate) is caught before the guard is set —
  // previously the guard came first, so a src arriving later was missed
  // forever on that page.
  if (img.dataset.nsfwWatch === "waiting") return;
  armSrcObserver(img);
  img.dataset.nsfwWatch = "waiting";
}

// The src-attribute observer, serving two states:
//  - "waiting": a classifiable src finally arrived -> handleImg; a data:
//    placeholder stays watched (it may still swap for the real src), a real
//    src disconnects the observer.
//  - "nsfwSwapWatch": the element was processed with a small data:
//    placeholder; when a non-data: src replaces it, re-route it (routeImg:
//    a GIF now goes to the frame sampler). Still data: or empty -> still a
//    placeholder, do nothing.
function armSrcObserver(img) {
  if (img.dataset.nsfwArmSrc === "1") return;
  img.dataset.nsfwArmSrc = "1";
  const srcMo = new MutationObserver(() => {
    const u = img.currentSrc || img.src;
    if (img.dataset.nsfwWatch === "waiting") {
      if (isClassifiableUrl(u)) {
        if (u.startsWith("data:") && u.length <= DATA_URL_MAX) img.dataset.nsfwSwapWatch = "1";
        else srcMo.disconnect();
        handleImg(img); // sets nsfwWatch to "done"
      }
      return;
    }
    if (img.dataset.nsfwSwapWatch === "1" && u && !u.startsWith("data:")) {
      delete img.dataset.nsfwSwapWatch;
      delete img.dataset.nsfwWatch; // "done" would block re-entry into watch()
      delete img.dataset.nsfwArmSrc;
      srcMo.disconnect();
      routeImg(img);
    }
  });
  srcMo.observe(img, {
    attributeFilter: ["src", "srcset", "data-src", "data-srcset", "data-lazy-src", "data-lazy-srcset"],
  });
}

function handleImg(img) {
  if (img.dataset.nsfwWatch === "done") return;
  img.dataset.nsfwWatch = "done";

  // Pre-blur before first paint: unknown size, or big enough to matter.
  const { w, h, known } = declaredSize(img);
  if (enabled && contextValid() && (!known || (w >= PREBLUR_MIN && h >= PREBLUR_MIN))) {
    img.classList.add("nsfw-pending");
    pendingTimeouts.set(img, setTimeout(() => {
      if (img.classList.contains("nsfw-pending") && !img.dataset.nsfwOccluded) {
        img.classList.remove("nsfw-pending");
      }
      pendingTimeouts.delete(img);
    }, 10000));
  }

  io.observe(img);
  img.addEventListener("load", () => onLoaded(img));
  img.addEventListener("error", () => img.classList.remove("nsfw-pending"));
  if (img.complete) onLoaded(img);
}

function onLoaded(img) {
  if (!img.isConnected || !enabled || !contextValid()) return;

  // Broken/unloadable in the page itself — nothing to classify.
  if (img.complete && img.naturalWidth === 0) {
    img.classList.remove("nsfw-pending");
    if (!img.dataset.nsfwClassified) img.dataset.nsfwClassified = img.currentSrc || img.src;
    return;
  }

  // Size is knowable now — release tiny images immediately, no model needed.
  // Tiny images: max(dim1, dim2) < MIN_W (decorative/small, no classification needed)
  if (img.naturalWidth && img.naturalHeight &&
      Math.max(img.naturalWidth, img.naturalHeight) < MIN_W) {
    img.classList.remove("nsfw-pending");
    if (!img.dataset.nsfwClassified) img.dataset.nsfwClassified = img.currentSrc || img.src;
    return;
  }

  // Keep it blurred until a verdict arrives.
  if (!img.dataset.nsfwOccluded) img.classList.add("nsfw-pending");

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

  // Content-side URL verdict cache: check before sending IPC
  const cachedProbs = cacheUrlGet(url);
  if (cachedProbs) {
    const verdict = verdictFromProbs(cachedProbs);
    console.log("[pornblock] [cache] " + (verdict || "SFW"), url);
    if (verdict && enabled) {
      occlude(img, verdict);
      addVerdict(url); // Tripwire: register NSFW verdict for page-level detection
      try {
        const host = new URL(url).hostname;
        chrome.runtime.sendMessage({ type: "STATS_BLOCK", domain: host });
      } catch {}
    }
    else img.classList.remove("nsfw-pending");
    img.dataset.nsfwClassified = url;
    return;
  }

  // Broken/unloadable in the page itself — nothing to classify
  if (img.complete && img.naturalWidth === 0) {
    img.classList.remove("nsfw-pending");
    if (!img.dataset.nsfwClassified) img.dataset.nsfwClassified = url;
    return;
  }

  // Size is knowable now — release tiny images immediately, no model needed.
  // Tiny images: max(dim1, dim2) < MIN_W (decorative/small, no classification needed)
  if (img.naturalWidth && img.naturalHeight &&
      Math.max(img.naturalWidth, img.naturalHeight) < MIN_W) {
    img.classList.remove("nsfw-pending");
    img.dataset.nsfwClassified = url;
    return;
  }

  // data: payloads beyond DATA_URL_MAX aren't worth classifying: leave the
  // image visible (no evidence, no meter) and mark it classified so repeated
  // trips don't spam retries.
  if (url.startsWith("data:") && url.length > DATA_URL_MAX) {
    img.dataset.nsfwClassified = url;
    img.classList.remove("nsfw-pending"); // release the fail-closed blur
    console.debug("[pornblock] data: payload > DATA_URL_MAX, leaving visible:", url.length + " chars");
    return;
  }

  img.dataset.nsfwClassified = url;
  // Skip URLs that already failed on this page (the 3× mapquest SVG spam)
  if (failedUrls.has(url)) {
    img.classList.remove("nsfw-pending");
    return;
  }
  img.classList.add("nsfw-pending");
  if (!img.dataset.nsfwOccluded) {
    pendingTimeouts.set(img, setTimeout(() => {
      if (img.classList.contains("nsfw-pending") && !img.dataset.nsfwOccluded) {
        img.classList.remove("nsfw-pending");
      }
      pendingTimeouts.delete(img);
    }, 10000));
  }

  const reqId = "r" + ++reqCounter;
  try {
    chrome.runtime.sendMessage({ type: "CLASSIFY_URL", url, reqId })
      .then((res) => {
        if (pendingTimeouts.has(img)) {
          clearTimeout(pendingTimeouts.get(img));
          pendingTimeouts.delete(img);
        }
        if (!res || !res.ok) {
          // Unclassifiable (undecodable, non-image content, fetch failure):
          // Per ARCHITECTURE §5.3 — unclassifiable + low prior ⇒ leave visible.
          // Text priors don't exist yet, so everything is low-prior for now.
          if (res?.unclassifiable) {
            img.classList.remove("nsfw-pending");
            console.debug("[pornblock] unclassifiable, leaving visible:", url);
          } else {
            console.warn("[pornblock] classify failed:", res?.error || "no response", url);
            img.classList.remove("nsfw-pending");
          }
          // Dedup: don't re-classify URLs that already failed on this page
          failedUrls.add(url);
          return;
        }
        // Cache successful verdicts on the content side
        cacheUrlSet(url, res.probs);
        const [nsfl, nsfw] = res.probs; // order: [NSFL, NSFW, SFW]
        const verdict = verdictFromProbs(res.probs);
        console.log(
          "[pornblock]",
          verdict || "SFW",
          res.ms + "ms",
          { NSFL: nsfl.toFixed(3), NSFW: nsfw.toFixed(3), SFW: res.probs[2].toFixed(3) },
          url
        );
        if (verdict && enabled) {
          occlude(img, verdict);
          addVerdict(url); // Tripwire: register NSFW verdict for page-level detection
          try {
            const host = new URL(url).hostname;
            chrome.runtime.sendMessage({ type: "STATS_BLOCK", domain: host });
          } catch {}
        }
        else img.classList.remove("nsfw-pending"); // SFW — render normally
      })
      .catch((e) => {
        console.warn("[pornblock] classify failed:", e?.message || e);
        img.classList.remove("nsfw-pending"); // offscreen died - don't leave it blurred
      });
  } catch (e) {
    // sendMessage throws synchronously when the context is invalidated
    contextValid();
  }
}

// Shadow DOM: document-level scans can't see <img>/<video> inside shadow
// roots, and a shadow root may only attach after the host lands (custom-
// element upgrade). Track every observed shadow root so processRoot() and
// revealAll() reach media inside them. Cross-origin shadow roots
// (.shadowRoot is null) are silently skipped; iframes are out of scope.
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
  root.querySelectorAll("video").forEach(watchMedia); // video discovery (document + shadow roots)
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

// Route <img> elements: blob: URLs go to in-page capture; everything else
// goes to the offscreen URL classification path (handles animated detection
// and multi-frame sampling in the offscreen document).
function routeImg(img) {
  const url = img.currentSrc || img.src;
  // In-page generated (canvas.toBlob / ImageBitmap / MediaRecorder). The
  // offscreen document can't fetch page-scoped blob: URLs, so route it to
  // the in-page capture path instead of the offscreen URL classifier.
  if (url && url.startsWith("blob:")) {
    watchBlobImg(img);
    return;
  }
  // All other images (http/https/data:) go to the offscreen URL path, which
  // performs magic-byte detection and multi-frame sampling for animated media.
  watch(img);
}

function sweep() {
  processRoot(document);
}