const en = document.getElementById("en");
const stats = document.getElementById("stats");

chrome.storage.local.get({ enabled: true, count: 0, lastMs: 0 }, (v) => {
  en.checked = v.enabled;
  stats.textContent = `Classified: ${v.count} · Last inference: ${v.lastMs}ms`;
});

en.addEventListener("change", () => chrome.storage.local.set({ enabled: en.checked }));
