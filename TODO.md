# PornBlock — Todo List

> Ordered by the agreed build sequence (§13). Items marked **[VERIFY]** need
> Chrome/ORT/runtime confirmation before the dependent code ships.

---

## 1. Architecture doc — ✅ Done
- [x] §4 Strike spec written — **superseded: §4 is now explicit URL blocking (§7)**
- [x] Tier 0 batched/chunked strategy
- [x] Bench gate + drawn-content gate for Tier 2
- [x] Runtime hypotheses flagged [VERIFY]

---

## 2. Tier 0 — URL/Domain blocking (NEXT)

### 2.1 Build the blocklist compiler — ✅ DONE
- [x] `scripts/build-blocklist.ts`
  - [x] Download `StevenBlack/hosts` porn-only (76,808 unique domains)
  - [x] Parse hosts format → bare domains
  - [x] Validate: lowercase, punycode IDN, reject IPs/junk/comments, dedupe
  - [x] Build **paired** DNR rules (block + main_frame redirect to blocked.html)
  - [x] Chunk into ~25k-domain rulesets (4 rulesets, 194 rules)
  - [x] Emit `src/rules/porn-*.json` + `meta.json` (with `baselineDomains`)

### 2.2 Manifest & runtime — ✅ DONE
- [x] `"declarativeNetRequest"` permission
- [x] 4 static rulesets in `declarative_net_request.rule_resources`
- [x] `blocked.html` in `web_accessible_resources` (redirect target)
- [x] Background: `getAvailableStaticRuleCount()` + enabled-ruleset logging
- [x] **Block page:** `blocked.html` + `blocked.js` (external script — CSP)
- [x] Runtime sync: daily alarm → fetch upstream → delta vs baseline →
  **atomic wholesale replace** of synced ID range (1,000,000–1,023,999);
  upstream removals ignored (safe staleness); no ID map, no snapshot store

### 2.3 Validation & testing
- [X] Load in Chrome: verify pornhub.com main frame → our blocked page
- [X] Verify `getAvailableStaticRuleCount` log shows all 4 rulesets enabled
- [X] Allowlist override: ~~dynamic `allow` rules~~ — **dropped: no allowlist in v1**
- [ ] "Proceed anyway" needs per-domain knowledge → design follow-up
  (webNavigation+`tabs.update` or regex-substitution dynamic rules)

---

## 3. Evaluation Bench (blocks Tier 2 threshold tuning & Tier 3)

### 3.1 Data assembly
- [ ] Curate 2–5k labeled images
  - SFW feed bias: swimwear, breastfeeding, medical, gym, art, beach, fashion
  - Explicit: porn, hentai, realistic nudes
  - **Drawn slice:** anime, hentai, illustration (own bucket)
- [ ] Label format: CSV/JSON with `path, label` (SFW|NSFW|NSFL|DRAWN)
- [ ] Store under `bench/data/` (git-ignored; download script in `scripts/`)

### 3.2 Bench runner
- [ ] `scripts/bench.ts` (Bun + onnxruntime-node)
  - Load `image-safety-classifier-xs` + optional text model
  - Sweep `NSFW_THRESHOLD` (0.50–0.95) and `NSFL_THRESHOLD` (0.50–0.95)
  - Metrics: FPR on SFW, recall on NSFW/NSFL, Drawn slice separate
  - Output: JSON + markdown table + ROC-like summary
- [ ] Target gate: **FPR < 0.5% on SFW feed at ≥95% recall on explicit**
- [ ] Drawn slice: if recall < 80% on DRAWN → flag for CLIP second head (§5.1)

---

## 4. Tier 2 Vision — Threshold tuning & Drawn gate

- [ ] Apply tuned thresholds from bench to `content.js` constants
- [ ] Add `modelVersion` to verdict cache key (`src/content.js` + `offscreen.js`)
- [ ] Add latency SLO measurement (P50/P95 unblur) + logging
- [ ] **Drawn gate:** if bench shows weakness on anime/hentai → spike a CLIP
  zero-shot probe (separate spike, not v1)

---

## 5. Wasm / Model-size Decision [VERIFY]

- [ ] Build a minimal test page that loads `ort.min.js` + model and logs
  which wasm binary is fetched (`resourceTiming` or fetch logs)
- [ ] Benchmark on machine **without WebGPU** (wasm path):
  - P50/P95 latency at pool sizes 1, 2, 3
  - CPU + memory profile
- [ ] Decide:
  - If jsep (~20+ MB) loads → GPU speed vs smaller CPU-only bundle
  - Consider: first-run model download with consent (shrink package)
  - Document decision in `ARCHITECTURE.md` §10

---

## 6. Tier 1 — Text Prior — **dropped for v1**

No text model, no keyword/flag priors; video cadence is a fixed constant.
`Xenova/toxic-bert`: **not in v1**.

---

## 7. Explicit URL Blocking (§4)

- [ ] User-block creation in the popup (current page, one click, or pasted URL)
- [ ] One dynamic DNR `main_frame` redirect rule per user-block → `blocked.html`
  (dedicated ID range 2,000,000–2,000,999, separate from the synced range)
- [ ] Audit log: `user-block-add` / `user-block-remove`
- [ ] Options/popup: live user-block list + one-click removal

**No strike machine, no decay, no PSL, no exemption list, no auto domain blocks.**

---

## 8. Video & GIF Sampling (last)

> Frames feed element occlusion only — no page-level NSFW-rate block meter.

- [ ] Video sampler: IntersectionObserver + `playing` state →
  `canvas.drawImage(video)` → `toDataURL("image/jpeg")` → `CLASSIFY_FRAME`
- [ ] Catch `SecurityError` (cross-origin direct) → classify `UNCLASSIFIABLE`
  → leave the element visible (never evidence); cadence stays fixed
- [ ] Concurrency cap: 2 videos, most-visible first
- [ ] Each NSFW/NSFL frame keeps *that element* occluded (page + other content stay alive)
- [ ] GIFs: `ImageDecoder` frames at t=0, 1s, 3s
- [ ] Fixed cadence: 3s (no adaptive tiers)

---

## 9. Runtime & Platform Hardening [VERIFY]

- [ ] Offscreen doc reuse: `getContexts()` on worker wake; handle "doc
  gone" race
- [ ] Worker death: port `onDisconnect` → reset queues, retry in-flight
  `reqId`, rebuild state from storage
- [ ] No keepalive heartbeat until measured cold-start
- [ ] `pool(3)` benchmark on non-WebGPU machine
- [ ] Test COEP/COOP for threaded wasm in offscreen doc
- [ ] Measure which wasm binary loads; decision + first-run download option
- [ ] License verification: image model, StevenBlack (toxic-bert conversion not in v1)

---

## 9. Product & Packaging

- [ ] Default mode: standard (recommend) + prominent strict toggle
- [ ] Strict mode: passcode/delay on settings, audit log, opt-in report
- [ ] Blocked page polish: domain, reason, no proceed in strict
- [ ] Options page: user-blocks live list + one-click removal, audit + config-change
  log, list version, storage usage
- [ ] Store listing: local-only promise next to permissions warning
- [ ] Scope note: Chrome desktop only (Android unsupported)

---

## 10. Open Decisions (to resolve before dependent work)

- [ ] Default mode: strict vs standard (recommend standard + toggle)
- [ ] Popularity source for chunk ordering: Tranco vs Cloudflare Radar
  (currently alphabetical — chunk 1 is not popularity-ordered yet)
- [ ] User-block matching: urlFilter vs regexFilter (v1 ships main_frame-only)
- [ ] Secondary blocklist sources (must pass validation)
- [ ] License confirmations (image model, StevenBlack — toxic-bert not in v1)

---

## Done / Confirmed

- [x] Architecture v2 written to `ARCHITECTURE.md` (incorporates all review)
- [x] Tier 2 image path working (local ONNX, pool(3), pre-blur, fail-closed)
- [x] Vendor assets: `ort.min.js`, wasm binaries, `model.onnx` (13 MB)
- [x] Manifest: MV3, `document_start`, `scripting`, `declarativeNetRequest` (to add)
- [x] Strike spec §4 written with all params — **superseded by §7 explicit URL blocking**
- [x] Tier 0 batched/chunked strategy with runtime enable logic
- [x] Bench gate + drawn-content gate defined
- [x] Video plan: sampler, SecurityError policy (**k-strike dropped in v1** — element occlusion only)
- [x] Hypotheses flagged [VERIFY] throughout