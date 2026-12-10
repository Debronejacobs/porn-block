// tripwire.js — page-level NSFW counter. Loads after occlusion.js.
// Tracks distinct media URLs that produced NSFW/NSFL verdicts on this page.
// At 5, triggers the page block and registers a DNR redirect rule.
// Provides: addVerdict, getCanonicalUrl

const TRIGGER_COUNT = 5;

// Set of distinct media URLs that produced NSFW/NSFL verdicts on this page
const pageVerdicts = new Set();

// Flag to ensure we only trip once per page load
let hasTripped = false;

// Get the canonical URL (origin + pathname, no query/hash)
function getCanonicalUrl() {
  try {
    const url = new URL(location.href);
    return url.origin + url.pathname;
  } catch {
    return null;
  }
}

// Current canonical URL (tracked for SPA navigation)
let currentCanonical = getCanonicalUrl();

// Notify background about URL change for SPA navigation blocking
function notifyUrlChange(canonical) {
  if (!canonical) return;
  chrome.runtime.sendMessage({
    type: "PAGE_URL_CHANGED",
    url: canonical,
  });
  console.log("[tripwire] URL changed:", canonical);
}

// Reset tripwire state for a new page (SPA navigation)
function resetForNewPage() {
  pageVerdicts.clear();
  hasTripped = false;
  currentCanonical = getCanonicalUrl();
  if (currentCanonical) {
    notifyUrlChange(currentCanonical);
  }
}

// Handle URL change - idempotent: early return if canonical unchanged
function onUrlChange() {
  const newCanonical = getCanonicalUrl();
  if (newCanonical && newCanonical !== currentCanonical) {
    resetForNewPage();
  }
}

// URL change detection: primary method via Navigation Timing API (Chrome 102+)
let navigationObserver = null;
if (typeof navigation !== "undefined" && navigation.addEventListener) {
  navigationObserver = (e) => {
    if (e.navigationType === "navigate" || e.navigationType === "push" || e.navigationType === "replace") {
      onUrlChange();
    }
  };
  navigation.addEventListener("currententrychange", navigationObserver);
}

// Fallback: popstate for back/forward, hashchange for hash navigation
const fallbackListeners = () => {
  onUrlChange();
};
window.addEventListener("popstate", fallbackListeners);
window.addEventListener("hashchange", fallbackListeners);

// Belt-and-braces: 500ms interval poll (top frame only)
let lastSeenHref = location.href;
setInterval(() => {
  if (window.top === window && location.href !== lastSeenHref) {
    lastSeenHref = location.href;
    onUrlChange();
  }
}, 500);

// Notify background on init (covers: page loaded before rule existed / rule added while tab open)
notifyUrlChange(currentCanonical);

// Register a verdict URL. Returns true if tripwire should fire (5th distinct URL)
function addVerdict(mediaUrl) {
  // Lazy guard: reset if canonical changed since last check
  const canonical = getCanonicalUrl();
  if (canonical !== currentCanonical) {
    onUrlChange();
  }

  if (hasTripped) return false; // already tripped on this page
  if (!mediaUrl) return false;

  pageVerdicts.add(mediaUrl);

  if (pageVerdicts.size >= TRIGGER_COUNT) {
    hasTripped = true;
    const canonicalUrl = getCanonicalUrl();
    if (canonicalUrl) {
      triggerPageBlock(canonicalUrl, pageVerdicts.size);
    }
    return true;
  }
  return false;
}

// Trigger the page block and notify background
function triggerPageBlock(canonicalUrl, count) {
  // Notify background to register DNR rule
  chrome.runtime.sendMessage({
    type: "PAGE_BLOCK",
    url: canonicalUrl,
    count: count,
  });

  console.log(`[tripwire] Page blocked: ${canonicalUrl} (${count} NSFW items detected)`);
}