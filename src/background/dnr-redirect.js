// dnr-redirect.js — dynamic DNR redirect handler for main_frame navigation.
//
// Static ruleset files use action {type: "block"}, which shows Chrome's
// default error page for any blocked request including main_frame navigations.
// This module registers a set of dynamic redirect rules — one per static
// block rule, restricted to main_frame — that navigate the user to our
// custom blocked.html instead.
//
// Paired-rule design matches scripts/build-blocklist.js; the redirect rules
// simply didn't make it into the shipped static baseline, so they are applied
// dynamically at worker start.

// Reserve IDs 1–999 for redirect rules; blocklist-sync uses 1_000_000+.
const ID_BASE = 1;
const ID_RANGE = 999;
const PRIORITY = 2; // must exceed static block rules (priority 1)

// Fetch every enabled static ruleset, pair a main_frame redirect rule next
// to each block rule, and apply them as dynamic rules in one atomic call.
export async function setupDnrRedirect() {
  // Early return if getStaticRules API is not available (MV3 limitation)
  if (typeof chrome.declarativeNetRequest.getStaticRules !== "function") {
    console.log("[dnr-redirect] getStaticRules unavailable; static baseline already has paired redirects");
    return;
  }
  const enabledSets = await chrome.declarativeNetRequest.getEnabledRulesets?.() ?? [];
  if (enabledSets.length === 0) {
    console.warn("[dnr-redirect] no enabled rulesets; skipping redirect setup");
    return;
  }

  const addRules = [];
  let nextId = ID_BASE;

  for (const rs of enabledSets) {
    let staticRules;
    try {
      staticRules = await chrome.declarativeNetRequest.getStaticRules({
        ruleSetId: rs.id,
      });
    } catch (e) {
      console.warn(
        `[dnr-redirect] failed to read static rules for ${rs.id}:`,
        e?.message || e
      );
      continue;
    }

    for (const rule of staticRules) {
      if (rule.id === undefined) continue;
      if (rule.action?.type !== "block") continue;
      const domains = rule.condition?.requestDomains;
      if (!domains || domains.length === 0) continue;

      addRules.push({
        id: nextId++,
        priority: PRIORITY,
        action: {
          type: "redirect",
          redirect: { extensionPath: "/blocked.html" },
        },
        condition: {
          requestDomains: domains,
          resourceTypes: ["main_frame"],
        },
      });

      if (nextId > ID_BASE + ID_RANGE - 1) break;
    }
    if (nextId > ID_BASE + ID_RANGE - 1) break;
  }

  if (addRules.length === 0) {
    console.warn("[dnr-redirect] no redirect rules generated");
    return;
  }

  // Remove any dynamic rules already occupying our ID range from a previous
  // worker session, then add the new set. `removeRuleIds` is processed
  // before `addRules`, so re-using the same IDs is safe.
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const staleIds = existing
    .filter((r) => r.id >= ID_BASE && r.id < ID_BASE + ID_RANGE)
    .map((r) => r.id);

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: staleIds,
    addRules,
  });

  console.log(
    `[dnr-redirect] ${addRules.length} main_frame redirect rules active` +
      (staleIds.length ? ` (replaced ${staleIds.length} stale)` : "")
  );
}
