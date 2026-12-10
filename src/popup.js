const dayNumber = document.getElementById("day-number");
const subtitle = document.getElementById("subtitle");
const todayCount = document.getElementById("today-count");
const topDomains = document.getElementById("top-domains");

// Get today's date string in "YYYY-MM-DD" format (local date)
function getLocalDateString() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Render the popup with stats
async function renderStats(stats, firstRun) {
  const { days, domains, cleanDays, todayCount: badgeCount } = stats;

  // Calculate Day number and subtitle
  if (cleanDays !== null) {
    dayNumber.textContent = `Day ${cleanDays}`;
    subtitle.textContent = "since last block";
  } else if (firstRun !== null) {
    const now = Date.now();
    const daysSinceInstall = Math.floor((now - firstRun) / (1000 * 60 * 60 * 24));
    dayNumber.textContent = `Day ${daysSinceInstall + 1}`;
    subtitle.textContent = "since install";
  } else {
    dayNumber.textContent = "Day 1";
    subtitle.textContent = "since install";
  }

  // Today's block count
  const todayStr = getLocalDateString();
  const todayRecord = days.find(d => d.date === todayStr);
  const todayBlockCount = todayRecord?.count ?? badgeCount ?? 0;
  todayCount.textContent = `blocked today · ${todayBlockCount}`;

  // Top domains (up to 3)
  if (domains && domains.length > 0) {
    const lines = domains.slice(0, 3).map(d => `${d.domain} · ${d.count}`);
    topDomains.textContent = lines.join("\n");
  } else {
    topDomains.textContent = "";
  }
}

// Load stats and render
async function load() {
  try {
    const stats = await chrome.runtime.sendMessage({ type: "GET_STATS" });
    if (stats?.error) {
      console.error("GET_STATS failed:", stats.error);
      return;
    }

    const { firstRun } = await chrome.storage.local.get({ firstRun: null });
    await renderStats(stats, firstRun);
  } catch (e) {
    console.error("Popup load failed:", e);
  }
}

load();