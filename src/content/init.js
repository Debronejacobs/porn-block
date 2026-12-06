// PornBlock content script — init. Loads 6th (last) of 6. Depends on all other files.
// Provides: mo (MutationObserver), initial sweep(), DOMContentLoaded wiring.
// Runs after all sibling files so every referenced function is already defined in the global scope.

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
// Periodic rescan: the MutationObserver only fires on added nodes, so any
// <img>/<video>/<canvas> that slips through (late SPA insert, re-initialized
// content-script context, shadow root attaching between observer passes)
// must be caught here. Idempotent via dataset guards + observedRoots set.
const RESCAN_MS = 2000;
setInterval(() => {
  if (document.hidden) return; // background tab: don't burn CPU
  const before = mediaWatchers.size;
  sweep();
  if (mediaWatchers.size > before)
    console.log("[pb-debug] periodic rescan caught new media, now tracking", mediaWatchers.size);
}, RESCAN_MS);

console.log("[pornblock] content script loaded (pre-blur + darken-on-verdict)");
