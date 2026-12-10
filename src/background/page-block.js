// page-block.js — dynamic DNR rule creation for page-level blocks.
// Records auto-blocked page URLs and registers redirect rules to blocked.html.
// Used when the tripwire detects 5+ NSFW items on a page.

import { getTodayCount } from "./stats.js";

const ID_BASE = 2000; // Reserve 2000-21999 for page-block rules (supports 20,000 URLs)
const ID_RANGE = 20000;
const MAX_STORED_URLS = 20000;

// Key in chrome.storage.local for the set of auto-blocked URLs
const STORED_URLS_KEY = "pageBlocks";

// Get next available rule ID (stored in chrome.storage.local)
let nextRuleId = ID_BASE;

async function getNextRuleId() {
  const result = await chrome.storage.local.get({ ruleCounter: nextRuleId });
  nextRuleId = result.ruleCounter;
  const id = nextRuleId;
  if (nextRuleId >= ID_BASE + ID_RANGE - 1) {
    console.warn("[page-block] Rule ID exhausted, max: " + (ID_BASE + ID_RANGE - 1));
  }
  nextRuleId++;
  await chrome.storage.local.set({ ruleCounter: nextRuleId });
  return id;
}

// Escape special regex characters in a string
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Canonical URL -> regex for DNR
// For "https://x.com/TwerkAnddSexx" -> /^https?://x\.com/TwerkAnddSexx/
// This matches the exact path and any deeper paths (like /TwerkAnddSexx/sub)
function urlToRegex(canonicalUrl) {
  const escaped = escapeRegex(canonicalUrl);
  return "^" + escaped;
}

// Check if we already have this URL blocked
async function isAlreadyBlocked(url) {
  const result = await chrome.storage.local.get({ [STORED_URLS_KEY]: [] });
  const stored = result[STORED_URLS_KEY];
  return stored.includes(url);
}

/**
 * Check if a canonical URL is in the page blocklist.
 * Matching semantics: exact match OR starts with stored + "/" (for deeper paths).
 * A stored "/TwerkAnddSexx" does NOT match "/TwerkAnddSexx2" (no trailing slash in stored).
 */
export async function isPageBlocked(canonical) {
  if (!canonical) return false;
  const result = await chrome.storage.local.get({ [STORED_URLS_KEY]: [] });
  const stored = result[STORED_URLS_KEY];
  if (!stored || stored.length === 0) return false;

  for (const blocked of stored) {
    // Exact match
    if (blocked === canonical) return true;
    // Deeper path: /blocked/path matches /blocked/path/subpath
    // Store normalized: ensure we compare with trailing slash for subpath matching
    const prefix = blocked.endsWith("/") ? blocked : blocked + "/";
    if (canonical.startsWith(prefix)) return true;
  }
  return false;
}


// Check storage limit
async function canStoreUrl() {
  const result = await chrome.storage.local.get({ [STORED_URLS_KEY]: [] });
  return result[STORED_URLS_KEY].length < MAX_STORED_URLS;
}

/**
 * Record a page block: store the canonical URL and add a DNR redirect rule.
 * Idempotent: if the URL is already blocked, skip.
 */
export async function recordPageBlock(canonicalUrl, count) {
  if (!canonicalUrl) return;

  try {
    // Check if already blocked
    if (await isAlreadyBlocked(canonicalUrl)) {
      console.log("[page-block] Already blocked (skip duplicate):", canonicalUrl);
      return;
    }

    // Check storage limit
    if (!(await canStoreUrl())) {
      console.warn("[page-block] Storage limit reached (" + MAX_STORED_URLS + " URLs), not blocking:", canonicalUrl);
      return;
    }

    // Get unique rule ID
    const ruleId = await getNextRuleId();

    // Build the DNR rule
    const regexFilter = urlToRegex(canonicalUrl);
    const rule = {
      id: ruleId,
      priority: 3, // higher than domain blocks (priority 1-2)
      action: {
        type: "redirect",
        redirect: { extensionPath: "/blocked.html" },
      },
      condition: {
        regexFilter,
        resourceTypes: ["main_frame", "sub_frame"],
      },
    };

    // Add the dynamic rule
    await chrome.declarativeNetRequest.updateDynamicRules({
      addRules: [rule],
      removeRuleIds: [],
    });

    // Store the URL in chrome.storage.local
    const result = await chrome.storage.local.get({ [STORED_URLS_KEY]: [] });
    const stored = result[STORED_URLS_KEY];
    stored.push(canonicalUrl);
    await chrome.storage.local.set({ [STORED_URLS_KEY]: stored });

    // Update badge count
    const todayCount = await getTodayCount();
    chrome.action.setBadgeText({ text: (todayCount + 1).toString() }).catch(() => {});

    console.log("[page-block] Added rule", ruleId, "for:", canonicalUrl);
  } catch (e) {
    console.warn("[page-block] Failed to record page block:", e?.message || e);
  }
}

/**
 * Initialize: restore existing dynamic rules from stored URLs on startup.
 * Restores the ruleCounter from storage to avoid ID collisions.
 */
export async function initPageBlockRules() {
  try {
    // Restore the rule counter from storage
    const counterResult = await chrome.storage.local.get({ ruleCounter: ID_BASE });
    nextRuleId = counterResult.ruleCounter;

    const result = await chrome.storage.local.get({ [STORED_URLS_KEY]: [] });
    const stored = result[STORED_URLS_KEY];

    if (stored.length === 0) return;

    // Get existing dynamic rules to check for duplicates
    const existing = await chrome.declarativeNetRequest.getDynamicRules();
    const existingRegexes = new Set(existing.map(r => r.condition?.regexFilter));

    const rulesToAdd = [];

    for (const url of stored) {
      const regex = urlToRegex(url);
      if (!existingRegexes.has(regex)) {
        rulesToAdd.push({
          id: nextRuleId++,
          priority: 3,
          action: {
            type: "redirect",
            redirect: { extensionPath: "/blocked.html" },
          },
          condition: {
            regexFilter: regex,
            resourceTypes: ["main_frame", "sub_frame"],
          },
        });
      }
    }
    // Compute required counter: ID_BASE + all stored URLs, or current counter if higher
    const requiredCounter = ID_BASE + stored.length;
    if (nextRuleId < requiredCounter) {
      nextRuleId = requiredCounter;
    }

    // Persist the counter so recordPageBlock never reuses restored IDs
    await chrome.storage.local.set({ ruleCounter: nextRuleId });


    if (rulesToAdd.length > 0) {
      await chrome.declarativeNetRequest.updateDynamicRules({
        addRules: rulesToAdd,
        removeRuleIds: [],
      });
      console.log("[page-block] Restored", rulesToAdd.length, "rules from storage");
    }

    // Check if we hit the limit
    if (stored.length >= MAX_STORED_URLS) {
      console.warn("[page-block] Storage limit reached (" + MAX_STORED_URLS + " URLs), new URLs will be rejected");
    }
  } catch (e) {
    console.warn("[page-block] Failed to init rules:", e?.message || e);
  }
}