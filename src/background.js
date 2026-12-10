// Background service worker: keeps a single offscreen document alive and
// forwards classification requests to it. Manages blocklist sync alarms.

import { registerAlarms } from "./background/alarms.js";
import { initStats, recordBlock, getStats, getTodayCount } from "./background/stats.js";
import { setupDnrRedirect } from "./background/dnr-redirect.js";
import { recordPageBlock, initPageBlockRules, isPageBlocked } from "./background/page-block.js";

// Register alarms at the top level of the service worker
registerAlarms().catch((e) => console.warn("[pornblock] alarm registration failed:", e?.message || e));

// Register DNR redirect handler so main_frame blocks navigate to blocked.html
setupDnrRedirect().catch((e) => console.warn("[pornblock] DNR redirect setup failed:", e?.message || e));

// Initialize page block rules from previous sessions
initPageBlockRules().catch((e) => console.warn("[pornblock] page-block init failed:", e?.message || e));

// Initialize stats database
initStats().catch(() => {});

// Badge: cobalt background, text = today's block count (empty at 0).
(async () => {
  try {
    chrome.action.setBadgeBackgroundColor({ color: "#1544EC" });
    const todayCount = await getTodayCount();
    chrome.action.setBadgeText({ text: todayCount > 0 ? String(todayCount) : "" });
  } catch (e) {
    console.warn("[pornblock] badge init failed:", e?.message || e);
  }
})();

let creating; // in-flight createDocument promise

async function ensureOffscreen() {
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl],
  });
  if (contexts.length > 0) return;

  if (creating) {
    await creating;
    return;
  }
  creating = chrome.offscreen
    .createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Run local ONNX image-safety classifier on fetched blobs and sampled video/GIF frames",
    })
    .catch((e) => {
      // Tolerate races where another call created it first
      if (!String(e?.message || e).includes("single offscreen")) throw e;
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}
// Warm the offscreen model ahead of the first classification so the 13 MB
// fetch + ORT session init aren't on the critical path of the first image.
// The offscreen doc outlives the worker, so this loads once, not per wake.
ensureOffscreen().catch((e) => console.warn("[pornblock] offscreen warm failed:", e?.message || e));

async function bumpStats(ms) {
  const { count = 0 } = await chrome.storage.local.get({ count: 0 });
  await chrome.storage.local.set({ count: count + 1, lastMs: ms });
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.target === "offscreen") return;
  if (msg?.type !== "CLASSIFY_URL" && msg?.type !== "CLASSIFY_FRAME" && msg?.type !== "STATS_BLOCK" && msg?.type !== "PAGE_BLOCK" && msg?.type !== "PAGE_URL_CHANGED" && msg?.type !== "GET_STATS") return;

  (async () => {
    try {
      if (msg?.type === "GET_STATS") {
        const stats = await getStats();
        const todayCount = await getTodayCount();
        chrome.action.setBadgeText({ text: todayCount > 0 ? String(todayCount) : "" }).catch(() => {});
        respond({ ...stats, todayCount });
        return;
      }
      if (msg?.type === "STATS_BLOCK") {
        if (msg?.domain) {
          await recordBlock(msg.domain);
        }
        const todayCount = await getTodayCount();
        chrome.action.setBadgeText({ text: todayCount > 0 ? String(todayCount) : "" }).catch(() => {});
        respond({ ok: true });
        return;
      }
      if (msg?.type === "PAGE_BLOCK") {
        await recordPageBlock(msg.url, msg.count);
        if (sender.tab?.id) {
          chrome.tabs.update(sender.tab.id, { url: chrome.runtime.getURL("blocked.html") }).catch(() => {});
        }
        const todayCount = await getTodayCount();
        chrome.action.setBadgeText({ text: todayCount > 0 ? String(todayCount) : "" }).catch(() => {});
        respond({ ok: true });
        return;
      }
      if (msg?.type === "PAGE_URL_CHANGED") {
        // Check if the URL is in the page blocklist (from tripwire or previous sessions)
        if (msg?.url && await isPageBlocked(msg.url)) {
          if (sender.tab?.id) {
            chrome.tabs.update(sender.tab.id, { url: chrome.runtime.getURL("blocked.html") }).catch(() => {});
          }
          console.log("[background] SPA navigation to blocked page:", msg.url);
        }
        respond({ ok: true, blocked: msg?.url ? await isPageBlocked(msg.url) : false });
        return;
      }
      await ensureOffscreen();
      const result = await chrome.runtime.sendMessage({
        target: "offscreen",
        type: msg.type,
        url: msg.url,
        dataUrl: msg.dataUrl,
        reqId: msg.reqId,
      });
      if (result?.ok && typeof result.ms === "number" && result.source !== "cache") {
        bumpStats(result.ms).catch(() => {});
      }
      respond(result);
    } catch (e) {
      respond({ error: String(e?.message || e) });
    }
  })();

  return true;
});

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    const v = await chrome.storage.local.get({ firstRun: null });
    if (!v.firstRun) {
      await chrome.storage.local.set({ firstRun: Date.now() });
    }

    if (details.reason !== "install") return;

    const tabs = await chrome.tabs.query({});
    let reloadedCount = 0;

    for (let i = 0; i < tabs.length; i++) {
      try {
        await chrome.tabs.reload(tabs[i].id);
        reloadedCount++;
      } catch (e) {
        // Silently continue on failure (e.g., chrome://, about:blank, chrome-extension://)
      }
      if (i < tabs.length - 1) {
        await new Promise(r => setTimeout(r, 250));
      }
    }

    console.log(`[pornblock] install: reloaded ${reloadedCount}/${tabs.length} open tabs`);
  } catch (e) {
    console.warn("[pornblock] install:", e?.message || e);
  }
});

// Verify static rulesets loaded (architecture §Tier 0: verify per-chunk counts).
// Low-budget devices may silently disable later rulesets — log what we see.
async function logStaticRuleStatus() {
  try {
    const available = await chrome.declarativeNetRequest.getAvailableStaticRuleCount();
    const enabledSets =
      (await chrome.declarativeNetRequest.getEnabledRulesets?.()) ?? [];
    console.log(`[pornblock] DNR status: available static rule budget: ${available}, enabled rulesets: ${enabledSets.join(", ") || "none"}`);
  } catch (e) {
    console.warn("[pornblock] DNR status check failed:", e);
  }
}

console.log("[pornblock] background worker started");
logStaticRuleStatus();