// alarms.js — alarm registration and handler routing for background service worker

import { registerBlocklistSyncAlarm, onAlarm, initialSync } from "./blocklist-sync.js";

export async function registerAlarms() {
  await registerBlocklistSyncAlarm();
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

// Global alarm handler — routes to specific handlers
chrome.alarms.onAlarm.addListener((alarm) => {
  console.log(`[alarms] Alarm fired: ${alarm.name}`);
  onAlarm(alarm);
});