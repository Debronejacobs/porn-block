// alarms.js — alarm registration and handler routing for background service worker

import { registerBlocklistSyncAlarm, onAlarm as blocklistOnAlarm, initialSync } from "./blocklist-sync.js";
import { onStatsAlarm } from "./stats.js";

const STATS_CLEANUP_NAME = "STATS_CLEANUP";

export async function registerAlarms() {
  await registerBlocklistSyncAlarm();
  await registerStatsCleanupAlarm();
  // Register other alarms here as needed (e.g., update check)

  // Also run initial sync on install/update
  chrome.runtime.onInstalled.addListener(async (details) => {
    if (details.reason === "install" || details.reason === "update") {
      console.log("[alarms] Extension installed/updated, running initial blocklist sync...");
      try {
        await initialSync();
      } catch (e) {
        console.error("[alarms] Initial sync failed:", e);
      }
    }
  });
}

// Register the stats cleanup alarm
async function registerStatsCleanupAlarm() {
  const existing = await chrome.alarms.get(STATS_CLEANUP_NAME);
  if (existing) {
    console.log("[alarms] Stats cleanup alarm already registered");
    return;
  }
  await chrome.alarms.create(STATS_CLEANUP_NAME, { periodInMinutes: 24 * 60 });
  console.log("[alarms] Daily stats cleanup alarm registered");
}

// Combined alarm handler
chrome.alarms.onAlarm.addListener((alarm) => {
  console.log(`[alarms] Alarm fired: ${alarm.name}`);
  onAlarm(alarm);
});

async function onAlarm(alarm) {
  if (alarm.name === STATS_CLEANUP_NAME) {
    await onStatsAlarm();
  } else {
    await blocklistOnAlarm(alarm);
  }
}