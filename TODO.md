# TODO — Productize PornBlock

> Positioning: **personal commitment tool**, not a filter and not a family product.
> Strict defaults, on-device only, everything resolvable by *deliberate* action.
> Streaks, lock-in, and a message-to-yourself on every block are the product.
> The extension is always on. No on/off control exists; uninstall is the only exit (Phase 8 makes that costly too).
> The classifier and blocklist are the engine, not the feature.

## Phase 0 — Housekeeping (do first, 1 session)
- [x] Commit + push the three uncommitted lines: install-time tab reload (`src/background.js`), package shrink (vendor/rules/meta/build-script), incognito `split` (manifest + docs)
- [x] Bump version `0.2.0` → keep until Phase 7; then `1.0.0`
- [x] Verify in real browser: incognito window classifies + blocks; install-reload fires on remove+re-add

## Phase 1 — Brand foundation
- [x] Design tokens: cobalt accent `#1544EC` (design.md — supersedes earlier teal), ink neutrals, verdict red `#D6453D` reserved for block chips; Playfair/Inter/JetBrains Mono roles; light surface (white-on-ink, not dark-first)
- [x] Logo: flat shield-with-slash, rounded corners; action icon + store icon
- [x] Block page revamp: calm dark surface, brand colors, reason-aware (site-blocked vs content-detected), no panic styling
- [x] CSS cleanup: `src/content.css` + block page adopt the tokens; kill dead classes

## Phase 2 — Stats + streaks (the retention loop)
- [x] Background → IndexedDB: per-day / per-domain block counters, 90-day retention, written only from the SW (never content scripts)
- [x] Streak: consecutive days with zero blocks; configurable reset (0 vs 1)
- [x] Popup revamp: "Day N", today's block count, top domains (status only, no controls)
- [x] Action badge: today's block count (cobalt, empty at 0)
- [ ] Daily browsing stats: attempts by time-of-day (heatmap row), top blocked domains

## Phase 3 — Options page (the real UI)
- [ ] `options.html/js` + `chrome.runtime.onInstalled` deep-link; replace/extend popup's role
- [ ] Sections: Status (model version, blocklist last-sync + count + Sync now) · Activity (14-day chart + top domains) · Tuning · Allowlist · Privacy card
- [ ] Tuning: presets Strict / Balanced / Lenient mapped to NSFW/NSFL thresholds (strict = default) + advanced sliders with plain-language hints
- [ ] Allowlist: domains/URLs; verdict cache consults it so re-blocks are instant; one-tap "Report false positive" entry point
- [ ] Incognito policy: "Also block in private windows" toggle (default on)
- [ ] Privacy card: static — "Everything runs on-device. No data leaves this machine."

## Phase 4 — Block page v2 (message + loop)
- [ ] "Message to yourself" field (options) rendered on every block — element overlays and full block page
- [ ] Reason + context on block page: which layer fired, site/domain (DNR redirects already carry template vars)
- [ ] "Report false positive" button → adds allowlist entry + confirms with toast

## Phase 5 — Commitment devices (the anti-uninstall tier 1)
- [ ] No off switch: no on/off control exists anywhere (popup/options) — removal is the only exit
- [ ] "Off" is not a setting: settings tune strictness (thresholds/allowlist), never enable/disable
- [ ] Hard lock (Phase 8) makes even removal costly

## Phase 6 — Daily report + partner share
- [ ] Report card (options): day summary — blocks by time band, streak, top attempts
- [ ] "Share with accountability partner": copies a text report to clipboard (or .txt download). Nothing auto-sent; sharing is a deliberate user act
- [ ] Onboarding: 3 first-run screens (what it does, privacy, pick strictness)

## Phase 7 — Ship 1.0
- [ ] i18n off, English-only; accessibility pass (contrast both themes)
- [ ] README: positioning, install, strict-defaults explainer, known limitations
- [ ] Store listing copy: local-only AI is the headline; version 1.0.0

## Phase 8 — Hard lock (stretch, Windows)
- [ ] Native-messaging helper: sets `HKCU\Software\Policies\Google\Chrome` → `ExtensionSettings` forced-install (no admin) = chrome://extensions "Remove" stops working
- [ ] Helper watches for removal → OS-level toast "your blocker was removed, your N-day streak is gone" (the only way to do uninstall notification)
- [ ] Documented unlock procedure; "Hard lock" toggle in options (default off)
- [ ] macOS/Linux: no user-level Chrome policies — document as "advanced" or skip

## Backlog / not now
- [ ] Swap to plain 12.7 MB ORT wasm build (saves ~11 MB; drops JSEP fallback kernels — needs browser retest)
- [ ] `blocklist-sync.js` early-batch `main_frame` redirect pairing fix (original analysis leftover)
- [ ] Sync-delta domains use hard `block` (Chrome error page), not the calm block page — needs main_frame redirect pairing in blocklist-sync.js
- [ ] ARCHITECTURE.md `[VERIFY]` items (per-rule size ceiling, secondary blocklist sources)
- [ ] Per-device profiles + encrypted settings sync (only if distribution demands)
- [ ] No telemetry, ever; no Tier-3 URL-learning; no cloud model updates