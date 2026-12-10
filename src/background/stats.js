// stats.js — IndexedDB-based block counters (SW-only).
// Day counters: { id: "day:2026-12-10", kind: "day", count: n, ts: Date.now(), hours: [24] }
// Domain counters: { id: "domain:reddit.com", kind: "domain", count: n, ts: Date.now() }

const DB_NAME = "pornblock_stats";
const DB_VERSION = 2; // bumped for hours array
const STORE_NAME = "blocks";

/**
 * Normalize a hostname: lowercase, strip port, strip leading "www."
 */
function normalizeHost(host) {
  try {
    const url = host.startsWith("http") ? host : `https://${host}`;
    const h = new URL(url).hostname;
    return h.replace(/^www\./, "").toLowerCase();
  } catch {
    return host.toLowerCase();
  }
}

/**
 * Get today's date string in "YYYY-MM-DD" format (local date).
 */
function getLocalDateString() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Open the IndexedDB database with proper upgrade handling.
 */
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
      // No schema migration needed; hours array is optional for old records
    };
  });
}

/**
 * Get a record from the store by key.
 */
function idbGet(store, key) {
  return new Promise((resolve, reject) => {
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Get all records from the store.
 */
function idbGetAll(store) {
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Wait for a transaction to complete.
 */
function waitTransaction(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Initialize the IndexedDB database. Idempotent - safe to call multiple times.
 */
export async function initStats() {
  try {
    const db = await openDB();
    db.close();
    console.log("[stats] IndexedDB initialized");
  } catch (e) {
    console.warn("[stats] init failed:", e?.message || e);
  }
}

/**
 * Record a block for the given domain. Updates both daily and domain counters
 * in a single transaction. Fire-and-forget - never rejects uncaught.
 * If the normalized host is empty (e.g., blob: URLs), only the day counter is updated.
 * Also increments the hour histogram for today's record.
 */
export async function recordBlock(domain) {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const now = Date.now();
    const dayKey = `day:${getLocalDateString()}`;
    const normalizedHost = normalizeHost(domain ?? "");
    const domainKey = `domain:${normalizedHost}`;

    // Get and increment day counter
    const dayRecord = (await idbGet(store, dayKey)) || { id: dayKey, kind: "day", count: 0, ts: now, hours: Array(24).fill(0) };
    dayRecord.count += 1;
    dayRecord.ts = now;

    // Increment hour histogram (local time)
    const currentHour = new Date().getHours();
    if (dayRecord.hours) {
      dayRecord.hours[currentHour] = (dayRecord.hours[currentHour] || 0) + 1;
    } else {
      dayRecord.hours = Array(24).fill(0);
      dayRecord.hours[currentHour] = 1;
    }

    store.put(dayRecord);

    // Only increment domain counter if domain is a non-empty string
    if (typeof normalizedHost === "string" && normalizedHost !== "") {
      const domainRecord = (await idbGet(store, domainKey)) || { id: domainKey, kind: "domain", count: 0, ts: now };
      domainRecord.count += 1;
      domainRecord.ts = now;
      store.put(domainRecord);
    }

    await waitTransaction(tx);
    db.close();
  } catch (e) {
    console.warn("[stats] recordBlock failed:", e?.message || e);
  }
}

/**
 * Get all stats: days and domains sorted appropriately, with cleanDays.
 * cleanDays = days since the last day with count >= 1.
 * Returns null if no day records with count >= 1 exist (data unknown).
 * Also returns todayHours array (24 entries) for the heatmap.
 */
export async function getStats() {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);

    const all = await idbGetAll(store);
    db.close();

    const days = [];
    const domains = [];
    let todayHours = Array(24).fill(0);

    for (const rec of all) {
      if (rec.kind === "day") {
        days.push({ date: rec.id.replace("day:", ""), count: rec.count });
        // Check if this is today's record for the hours histogram
        const today = getLocalDateString();
        if (rec.id === `day:${today}` && Array.isArray(rec.hours)) {
          todayHours = rec.hours;
        }
      } else if (rec.kind === "domain") {
        const d = rec.id.replace("domain:", "");
        domains.push({ domain: d, count: rec.count, ts: rec.ts });
      }
    }

    // Sort days descending by date
    days.sort((a, b) => b.date.localeCompare(a.date));

    // Sort domains by count descending, then by domain name for stability
    domains.sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));

    // Calculate cleanDays: days since the last day with count >= 1
    const today = getLocalDateString();
    const [todayY, todayM, todayD] = today.split("-").map(Number);
    const todayDate = new Date(todayY, todayM - 1, todayD);

    // Find the last block date (max date with count >= 1)
    const blockingDays = days.filter(d => d.count >= 1);
    let cleanDays = null;

    if (blockingDays.length > 0) {
      // Find max date among blocking days
      const lastBlockDateStr = blockingDays
        .map(d => d.date)
        .sort()
        .reverse()[0];
      const [lastY, lastM, lastD] = lastBlockDateStr.split("-").map(Number);
      const lastBlockDate = new Date(lastY, lastM - 1, lastD);

      // If today has blocks, cleanDays is 0
      if (lastBlockDateStr === today) {
        cleanDays = 0;
      } else {
        // Whole-day difference
        const diffTime = todayDate - lastBlockDate;
        cleanDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      }
    }

    return { days, domains, cleanDays, todayHours };
  } catch (e) {
    console.warn("[stats] getStats failed:", e?.message || e);
    return { days: [], domains: [], cleanDays: null, todayHours: Array(24).fill(0) };
  }
}
/**
 * Get today's block count.
 * Returns 0 if no records exist for today.
 */
export async function getTodayCount() {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const dayKey = `day:${getLocalDateString()}`;
    const rec = await idbGet(store, dayKey);
    db.close();
    return rec?.count ?? 0;
  } catch (e) {
    console.warn("[stats] getTodayCount failed:", e?.message || e);
    return 0;
  }
}


/**
 * Cleanup old entries (older than 90 days).
 */
export async function cleanupStats() {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);

    const cutOff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    let deletedCount = 0;

    const all = await idbGetAll(store);

    for (const rec of all) {
      if (rec.id.startsWith("day:")) {
        const [y, m, d] = rec.id.split(":")[1].split("-").map(Number);
        const recTime = Date.UTC(y, m - 1, d) + 86400000 - 1; // end of that day
        if (recTime < cutOff) {
          store.delete(rec.id);
          deletedCount++;
        }
      } else if (rec.id.startsWith("domain:") && rec.ts < cutOff) {
        store.delete(rec.id);
        deletedCount++;
      }
    }

    await waitTransaction(tx);
    db.close();

    if (deletedCount > 0) {
      console.log(`[stats] Cleaned up ${deletedCount} old entries`);
    }
  } catch (e) {
    console.warn("[stats] cleanupStats failed:", e?.message || e);
  }
}

/**
 * Alarm handler for stats cleanup.
 */
export async function onStatsAlarm() {
  try {
    await cleanupStats();
  } catch (e) {
    console.warn("[stats] alarm handler failed:", e?.message || e);
  }
}