// PornBlock content script — occlusion. Loads 2nd of 6. Depends on core.js.
// Provides: attachIndicator, revealMedia, occlude, blockMedia, neutralizeMedia, restoreMedia, revealAll, rearmMedia.
// All terminal non-occluding paths call revealMedia(); revealAll() releases all occlusions on disable.

// Opaque black overlay (defense in depth over the filtered media itself) with
// a hover label so the block is discoverable without leaking content.
function attachIndicator(el, verdict) {
  const indicator = document.createElement("div");
  indicator.className = "nsfw-indicator";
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
function revealMedia(el) { el.classList.remove("nsfw-pending"); }

// Darken-only block for <img> (static images + GIFs): solid black, no
// pixels, no silhouette, layout-preserving.
function occlude(el, verdict) {
  if (el.dataset.nsfwOccluded) return;
  el.dataset.nsfwOccluded = verdict;
  el.classList.remove("nsfw-pending");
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
  el.classList.remove("nsfw-pending");

  el.dataset.nsfwBlockSrc = el.getAttribute("src") || "";
  el.dataset.nsfwBlockPoster = el.getAttribute("poster") || "";
  el.dataset.nsfwBlockControls = el.hasAttribute("controls") ? "1" : "";
  el.dataset.nsfwBlockAutoplay = el.hasAttribute("autoplay") ? "1" : "";
  neutralizeMedia(el); // kill playback + audio, and stop the page reviving it
  tagBlockedContainer(el); // sticky: block any replacement element in this container

  el.style.filter = "brightness(0)";
  el.style.transition = "filter 0.2s ease";
  el.style.pointerEvents = "none"; // no playing, no scrubbing
  attachIndicator(el, verdict);
}
// Tag a stable ancestor of a blocked <video> so any replacement element
// appearing in the same container (e.g. after a seek / player re-create) is
// neutralized immediately without re-running inference.
// Walk up for a container that looks like a logical unit (id / data-id /
// semantic block tag); fall back to ~4 levels up. Idempotent: blockMedia()
// already returns early when already occluded, so this runs once per block.
function tagBlockedContainer(el) {
  let c = el.parentElement, up = 0;
  while (c && up < 6) {
    const hasId = c.id || c.dataset.id || c.dataset.testid || c.dataset.postId;
    const role = c.getAttribute("role");
    const sem = /^(article|section|li|figure|main)$/i.test(c.tagName);
    if (hasId || role === "article" || role === "listitem" || role === "group" || sem) {
      c.dataset.pbContainerBlocked = "1";
      c.dataset.pbContainerBlockedAt = String(Date.now());
      return;
    }
    c = c.parentElement;
    up++;
  }
  let f = el;
  for (let i = 0; i < 4 && f.parentElement; i++) f = f.parentElement;
  if (f !== el) {
    f.dataset.pbContainerBlocked = "1";
    f.dataset.pbContainerBlockedAt = String(Date.now());
  }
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
  el.srcObject = null; // kill MediaSource-extensions handle (MSE / blob players)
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
    r.querySelectorAll(".nsfw-pending").forEach((i) => i.classList.remove("nsfw-pending"));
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
    r.querySelectorAll("[data-pb-container-blocked]").forEach((e) => {
      delete e.dataset.pbContainerBlocked;
      delete e.dataset.pbContainerBlockedAt;
    });
    r.querySelectorAll(".nsfw-occluder").forEach((o) => o.remove());
    r.querySelectorAll(".nsfw-indicator").forEach((o) => o.remove());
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
