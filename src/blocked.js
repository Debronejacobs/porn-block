// blocked.js — logic for the block page (external file: extension CSP forbids inline scripts)

const goBackBtn = document.getElementById("goBackBtn");
const closeTabBtn = document.getElementById("closeTabBtn");
const factsEl = document.getElementById("facts");

// Read reason and domain from URL query params if present
function readQueryParams() {
  const params = new URLSearchParams(window.location.search);
  return {
    reason: params.get("reason"),
    domain: params.get("domain"),
  };
}

// Report this blocked navigation to stats (SW-only IDB writer).
// The DNR main_frame redirect preserves the original URL as referrer.
(function reportBlock() {
  try {
    const ref = document.referrer;
    if (!ref) return;
    const u = new URL(ref);
    if (!/^https?:$/.test(u.protocol)) return; // extension/data refs don't count
    chrome.runtime.sendMessage({ type: "STATS_BLOCK", domain: u.hostname });
  } catch {}
})();

// Map reason codes to user-friendly descriptions
function getReasonLabel(reason) {
  const labels = {
    "domain-blocked": "blocked by domain list",
    "user-blocked": "blocked by you",
    "content-blocked": "blocked by content filter",
  };
  return labels[reason] || reason;
}

// Render factual details in mono font with context-aware text
function renderFacts() {
  const { reason, domain } = readQueryParams();

  if (!domain && !reason) {
    // No params = generic calm copy already in the HTML
    return;
  }

  const labels = [];

  if (domain) {
    labels.push(domain);
  }

  if (reason) {
    const reasonLabel = getReasonLabel(reason);
    labels.push(reasonLabel);
  }

  factsEl.textContent = labels.join(" • ");
}

goBackBtn.addEventListener("click", () => {
  if (history.length > 1) {
    history.back();
  } else {
    window.location.href = "https://www.google.com";
  }
});

closeTabBtn.addEventListener("click", () => {
  window.close();
});

renderFacts();
