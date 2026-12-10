// blocklist-sync.js — runtime delta sync for porn blocklist.
// Fetches upstream, computes the delta vs the shipped static baseline,
// and replaces the synced dynamic rules wholesale in ONE atomic
// updateDynamicRules call. Upstream removals are intentionally ignored:
// a domain dropped upstream stays blocked until the next release (fail-closed).

const UPSTREAM_URL =
  "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/porn-only/hosts";

const SYNC_ALARM_NAME = "BLOCKLIST_SYNC";
const SYNC_PERIOD_MINUTES = 24 * 60; // daily

// Fixed ID range for synced dynamic rules — cannot collide with learned or
// user rules, which use IDs outside this range.
const SYNC_RULE_ID_BASE = 1_000_000;
const SYNC_RULE_ID_COUNT = 24_000; // headroom within the 30k safe dynamic budget

// Must match BATCH_SIZE in scripts/build-blocklist.js
const BATCH_SIZE = 800;

export { SYNC_RULE_ID_BASE, SYNC_RULE_ID_COUNT, BATCH_SIZE };

function parseHosts(text) {
  const domains = new Set();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    const candidate = parts[parts.length - 1].toLowerCase().trim();
    if (!candidate) continue;
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(candidate)) {
      const clean = candidate.replace(/^\.+/, "");
      try {
        const ascii = new URL(`http://${clean}`).hostname;
        domains.add(ascii);
      } catch {
        // invalid hostname, skip
      }
    }
  }
  return domains;
}

async function loadBaselineDomains() {
  // Preferred: meta.json carries the exact baseline domain list from the
  // release-time build (scripts/build-blocklist.js).
  try {
    const response = await fetch(chrome.runtime.getURL("rules/meta.json"));
    if (response.ok) {
      const meta = await response.json();
      if (Array.isArray(meta.baselineDomains)) {
        return new Set(meta.baselineDomains);
      }
    }
  } catch (e) {
    console.warn("[blocklist-sync] meta.json unavailable, falling back to rulesets:", e);
  }

  // Fallback: reconstruct the baseline from the shipped rulesets.
  const baseline = new Set();
  for (let i = 1; i <= 10; i++) {
    try {
      const resp = await fetch(chrome.runtime.getURL(`rules/porn-${i}.json`));
      if (!resp.ok) break;
      const rules = await resp.json();
      for (const rule of rules) {
        for (const domain of rule.condition?.requestDomains ?? []) {
          baseline.add(domain);
        }
      }
    } catch {
      break;
    }
  }
  return baseline;
}

export async function syncBlocklist() {
  console.log("[blocklist-sync] Sync started");

  const baseline = await loadBaselineDomains();
  console.log(`[blocklist-sync] Baseline domains: ${baseline.size}`);

  const response = await fetch(UPSTREAM_URL, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Upstream fetch failed: HTTP ${response.status}`);
  }
  const fetched = parseHosts(await response.text());
  console.log(`[blocklist-sync] Upstream domains: ${fetched.size}`);

  // Delta = domains upstream blocks that the shipped baseline does not cover.
  // Upstream REMOVALS are ignored (§ safe staleness).
  const delta = [];
  for (const domain of fetched) {
    if (!baseline.has(domain)) delta.push(domain);
  }
  console.log(`[blocklist-sync] Delta (new domains): ${delta.length}`);

  const batches = [];
  for (let i = 0; i < delta.length; i += BATCH_SIZE) {
    batches.push(delta.slice(i, i + BATCH_SIZE));
  }
  if (batches.length > SYNC_RULE_ID_COUNT) {
    console.warn(`[blocklist-sync] Delta truncated: ${batches.length} batches > ${SYNC_RULE_ID_COUNT} budget`);
    batches.length = SYNC_RULE_ID_COUNT;
  }

  // Wholesale replace: one atomic call removes the entire synced ID range
  // (nonexistent IDs are ignored) and adds the fresh batched rules.
  const removeRuleIds = Array.from({ length: SYNC_RULE_ID_COUNT }, (_, i) => SYNC_RULE_ID_BASE + i);
  const addRules = batches.map((batch, i) => ({
    id: SYNC_RULE_ID_BASE + i,
    priority: 1,
    action: { type: "block" },
    condition: { requestDomains: batch }
  }));

  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });

  console.log(`[blocklist-sync] Sync complete: ${addRules.length} batched rules, ${delta.length} domains`);
  return { added: delta.length, rules: addRules.length };
}

export async function registerBlocklistSyncAlarm() {
  const existing = await chrome.alarms.get(SYNC_ALARM_NAME);
  if (existing) {
    console.log("[blocklist-sync] Alarm already registered");
    return;
  }
  await chrome.alarms.create(SYNC_ALARM_NAME, { periodInMinutes: SYNC_PERIOD_MINUTES });
  console.log("[blocklist-sync] Daily sync alarm registered");
}

export async function onAlarm(alarm) {
  if (alarm.name !== SYNC_ALARM_NAME) return;
  try {
    await syncBlocklist();
  } catch (e) {
    console.error("[blocklist-sync] Sync failed:", e);
  }
}

export async function initialSync() {
  try {
    await syncBlocklist();
  } catch (e) {
    console.error("[blocklist-sync] Initial sync failed:", e);
  }
}