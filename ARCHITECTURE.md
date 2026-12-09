# PornBlock — Architecture

> Status: agreed design, v2. Incorporates the architecture review
> (explicit-URL-blocking §4, batched DNR rules, runtime hypotheses).
> Items marked **[VERIFY]** are Chrome/ORT behaviors or license facts that are
> believed-but-untested; they must be confirmed before the dependent tier ships.
> The Tier 2 image path is built and working; everything else is spec'd here.

## 1. Mission

A local-only Chrome **desktop** extension (MV3) that acts like a moderator for
the browser: it blocks pornographic content at the **cheapest tier that works**,
and escalates only when evidence accumulates. All inference runs on-device. No
images, text, or browsing data ever leave the machine.

## 2. Design principles

1. **Triage, don't scan everything.** A mod reviews flags, not every post.
2. **Vision decides, lists short-circuit.** The visual model makes the only
   per-element calls (text/keyword priors are dropped for v1 — no text model,
   no keyword list). Domain lists block outright with zero inference.
3. **Fail-closed at the element.** A blurred image that later proves safe is a
   minor cost; a visible NSFW image is not.
   Page-level blocking is user-explicit (§4), not evidence-driven in v1.
4. **One ML runtime.** Image model (and, only if real use justifies it, a text
   model) run as ONNX in the single vendored `onnxruntime-web` offscreen doc.
5. **Block explicitly, reversibly.** The machine occludes elements per
   verdict; the user explicitly blocks URLs/paths they want gone. Every
   user-block is a dynamic DNR rule, auditable and one-click removable.
   Nothing auto-blocks a whole page or domain in v1.
6. **Unclassifiable ⇒ visible.** Every terminal non-occluding path calls `revealMedia()`
   (unclassifiable, SFW, fetch/decode failure, offscreen death, taint) — a blurred
   element must never be left permanently covered. `revealAll()` releases
   `.nsfw-mvp-pending` on any tag (not just img/video).

## 3. Tiered pipeline

```mermaid
graph TD
    A[Navigation or media element appears] --> B{Tier 0: DNR blocklist}
    B -->|domain blocked| C[BLOCKED - redirect to block page<br>zero inference cost]
    B -->|user-blocked URL| C2[BLOCKED - redirect to block page<br>dynamic main_frame rule]
    B -->|pass| E[Tier 1: cheap filters]
    E -->|icon / hidden| D[do nothing]
    E -->|data URI| F[classified via offscreen fetch]
    F -->|image: classify URL| H[offscreen ORT<br>image session]
    F -->|video / GIF: sample frames| I[offscreen ORT<br>image session, per-frame]
    H --> J{Fusion}
    I --> J
    J -->|SFW| K[unblur]
    J -->|NSFW / NSFL| L[occlude element<br>page + other content stay alive]
    J -->|unclassifiable| Z[leave visible<br>never evidence]
```

### Tier 0 — URL/domain blocking (declarativeNetRequest)

**Platform constraints (verified, developer.chrome.com):**
- Static rulesets: 100 declared / 50 enabled / **≥30,000 rules guaranteed**
  (`GUARANTIeed_MINIMUM_STATIC_RULES`); more load on capable devices.
- Dynamic rules: 5,000 (unsafe) / **30,000 (safe, Chrome 121+)**.
- Session rules: 5,000.
- `getAvailableStaticRuleCount()` returns the current remaining budget.

**Source (verified):** `StevenBlack/hosts` → `alternates/porn-only/hosts`:
**76,889 entries**. Unified stricter variants (e.g. fakenews-gambling-porn,
172,865 lines) ship as optional presets. Additional sources are secondary and
must pass the same validation pipeline.

**Rule shape — batched, paired:**
- One DNR rule per **batch of 500–1000 domains** in the rule's
  `requestDomains` array (matches subdomains), action `block`, priority 1.
  ~77k domains → **~100 rules**, not 77k rules.
- **CONFIRMED (was [VERIFY]):** DNR rules without an explicit
  `resourceTypes` condition match **all resource types except `main_frame`**
  (docs: "If neither resourceTypes nor excludedResourceTypes is specified, all
  resource types except main_frame are blocked"). Bare block rules therefore
  never block page navigations — which is exactly the bug that shipped in v1:
  pornhub subresources died while the page itself loaded.
- Fix: **paired rules per batch** — (a) `block` rule, priority 1, no
  resourceTypes (covers subresources); (b) `redirect` rule, priority 2,
  `resourceTypes: ["main_frame"]` → `extensionPath: "/blocked.html"`. Higher
  priority wins, so navigations get our block page; everything else is
  silently blocked. Total ≈ 2× rules (~194 for 77k domains) — still trivial.
43:      │ - Find imgs │     │ - Routing   │     │                  │
44:      │             │     │ - Routing   │     │                  │
45:      │ - Find imgs │     │ - Lifecycle │     │                  │
46:      │             │     │             │     │                  │
47:      │             │     │             │     │                  │
48:      │             │     │             │     │                  │
49:      │             │     │             │     │                  │
50:      │             │     │             │     │                  │
51:      │             │     │             │     │                  │
52:      │             │     │             │     │                  │
53:      │             │     │             │     │                  │
54:      │             │     │             │     │                  │
55:      │             │     │             │     │                  │
56:      │             │     │             │     │                  │
57:      │             │     │             │     │                  │
58:      │             │     │             │     │                  │
59:      │             │     │             │     │                  │
60:      │             │     │             │     │                  │
61:      │             │     │             │     │                  │
62:      │             │     │             │     │                  │
63:      │             │     │             │     │                  │
64:      │             │     │             │     │                  │
65:      │             │     │             │     │                  │
66:      │             │     │             │     │                  │
67:      │             │     │             │     │                  │
68:      │             │     │             │     │                  │
69:      │             │     │             │     │                  │
70:      │             │     │             │     │                  │
71:      │             │     │             │     │                  │
72:      │             │     │             │     │                  │
73:      │             │     │             │     │                  │
74:      │             │     │             │     │                  │
75:      │             │     │             │     │                  │
76:      │             │     │             │     │                  │
77:      │             │     │             │     │                  │
78:      │             │     │             │     │                  │
79:      │             │     │             │     │                  │
80:      └─────────────┘     └─────────────┘     └──────────────────┘
  per-rule substitution for batched domains), so `blocked.html` is generic.
  A "proceed anyway" button requires knowing the domain — it needs the
  follow-up design (webNavigation+`tabs.update` or regex-substitution dynamic
rules). Until then the escape hatch is one-click unblock in Options (§4.8).
- Because one malformed entry can invalidate a whole batched rule (and Chrome
  *skips* invalid static rules rather than failing the load), build-time
  validation is load-bearing:
  - strip hosts-format artifacts (`0.0.0.0 `, comments, blanks);
  - lowercase, validate hostname grammar, convert IDN → punycode, reject
    non-domain entries (IPs, wildcards, paths);
  - dedupe (exact + registrable-domain collapse) and sort.
- **[VERIFY]** per-rule size ceiling for `requestDomains` batches (batch size
  500–1000 chosen to stay well under it; confirm empirically on first load).

**Chunking — the 30k guarantee:**
- Split validated domains into **rulesets of ~25,000 domains each**
  (~4 rulesets for 77k), declared in `rule_resources`.
- Order chunks by popularity — the most-visited domains go in chunk 1.
  Popularity source: intersection with a public top-1M list (Tranco or
  Cloudflare Radar) at build time; source choice is an open decision.
- At runtime, enable chunks **in priority order**, checking
  `getAvailableStaticRuleCount()` before each enable, and verify per-chunk
  rule counts after enabling (log any skipped/missing rules). On constrained
  devices, later chunks may stay disabled — acceptable degradation.

**Block page:** blocked navigations `redirect` to `blocked.html`
(extension page; also listed in `web_accessible_resources`). Shows a generic
block message with go-back/close actions — see the per-rule substitution
tradeoff above.

**No allowlist:** the upstream list is porn-specific, so no user allowlist
mechanism is needed. The escape hatch is one-click unblock (§4), which
removes the dynamic rule; the user may re-block the URL explicitly (§4).

**Updates:** list refreshes ride the **extension-update cadence**. Prefer
more frequent releases over runtime delta fetching; dynamic-rule budget is
reserved for explicit user-block rules (§4).

### 4. Explicit URL blocking (replaces the old strike & escalation spec)

v1 has **no learning loop**. The machine decides **per-element** (blur/
occlude); the human decides **per-URL** (block). Nothing auto-blocks a whole
page or domain. There is no strike bar, no decay, no PSL, no exemption list,
and no auto-install of domain rules.

**4.1 A user-block.** An explicit, manual block of a URL or path (e.g.
`*.reddit.com/r/GirlsWhoRideDick/*`), created from the popup (one click on
the current page, or paste a URL) and removed from the same place. It is
**never** derived from evidence.

**4.2 Rule shape.** Each user-block installs ONE dynamic DNR rule:
`urlFilter`/`regexFilter` matching the given URL/path, `resourceTypes:
["main_frame"]`, action `redirect` → `extensionPath: "/blocked.html"`.
IDs live in a dedicated user-block range (2,000,000–2,000,999), separate from
the synced range (1,000,000–1,023,999) so they never collide.

**4.3 main_frame-only (v1).** A user-block targets *navigating to* a page,
not *using a host*. main_frame-only kills the one navigation; it does not
touch that host's subresources on other pages, so it cannot break legitimate
embeds. (Subresource matching is a later option, not v1.)

**4.4 Reversibility & audit.** Every add/remove writes to the audit log
(timestamp, URL/path, user action). The popup/options shows the live list with
one-click removal; removing the rule restores navigation immediately. An
unblocked URL can be re-blocked — evidence is irrelevant, it's the user's call.

### Tier 1 — Cheap filters (shipped)

- Triage that gates vision: longest side ≥100 px, visible, skip svg. `data:` URIs and `blob:` URLs are classified too (offscreen fetch; in-page capture for blob).
- **Text priors are dropped for v1** (no text model, no keyword list):
  their only job was to tighten thresholds/video cadence, and v1 has no
  page-level meter to feed. Video cadence is a fixed constant instead.
- **Lazy-load resilience:** elements with no src/poster are observed; a src/poster
  that arrives later is processed (see `armSrcObserver()`, `watchPoster()`).
  A data: placeholder keeps `nsfwSwapWatch` armed; a real src replacing it is
  re-routed via `routeImg()`.

### Tier 2 — Vision

**Images (shipped):** content script → background → offscreen;
`image-safety-classifier-xs` (13 MB), input `image` `[1,3,224,224]` raw 0-255
CHW, output `probabilities` `[NSFL, NSFW, SFW]`, pool of 3, pre-blur at DOM
insert, fail-closed on error.

**5.1 Evaluation bench — cancelled.**
The model creator has published the evaluation for
`image-safety-classifier-xs`; both NSFW and NSFL thresholds are user-tuned
constants in `src/content/core.js` (NSFW 0.48 / NSFL 0.55; tune up if SFW media
is falsely blocked).
Drawn-content gap (anime/hentai): a small CLIP second
head (zero-shot or linear probe) is built **only** if misses are observed
in real use — not pre-emptively.

**5.2 Latency SLOs.** P50 **<200 ms**, P95 **<800 ms** to unblur above-fold
images on mid-tier hardware. IntersectionObserver priority applies to images
(as it does to video): viewport first, then scroll margin.

**5.3 Video (last — after the image path is stable in real use).**
- Sample **visible, playing** `<video>` elements; play the video and classify
  each frame. Also classify the current frame for a paused video with
  `readyState>=2` and no classifiable poster (`nsfwPausedFrame` marker;
  poster owns the unplayed signal when present).
- **Tainted-canvas reality:** `drawImage`+`toDataURL` works on MSE players
  (same-origin `blob:` source) and **throws SecurityError on cross-origin
  direct files**. Catch it and classify the element *unclassifiable*.
  Policy: unclassifiable ⇒ leave the element visible (never evidence);
  video cadence is a fixed constant.
- **Concurrency cap:** at most **2** concurrently-sampled videos, most-visible
  first; measure CPU before raising.
- Each sampled frame is an element verdict that occludes *that element*; the
  page and its other content stay alive. Cadence is a fixed constant (3s),
  not text-prior-driven.
- **Cache keys include the model version** (§7).
- DRM (EME) is unreadable — accepted limitation, covered by the
  unclassifiable policy above.
- **Video persistence:** a video only blocks after 2 of the last 3 samples
  are NSFW/NSFL (constants `PERSIST_WINDOW=3`, `PERSIST_REQUIRED=2` in core.js);
  one spiked frame is diluted by subsequent SFW samples.
- **Degenerate-frame skip:** near-black or low-contrast frames (low mean luminance
  or variance) are skipped before inference; detection constants `DEGEN_MAX_MEAN`,
  `DEGEN_MIN_VAR` in core.js.

### Tier 2 Discovery Surfaces

**Images:** `<img>` elements are discovered via MutationObserver and processed
through the standard URL classification path. CSS `background-image` on a
bounded tag list (`BG_SELECTOR`: `div,section,article,main,aside,header,footer,figure,nav,li,a`)
is also discovered; first ≤3 `url()` layers are classified (http/https/data/blob only).
Discovery-time only: style/class toggles after discovery are a documented limitation.

**Shadow DOM:** open shadow roots are observed with the same MutationObserver;
roots attaching after insertion (custom-element upgrade) are caught by a
microtask+rAF re-probe (`checkShadowRoot()`). Cross-origin shadow roots
(`.shadowRoot` is null) and iframes are out of scope.

**Video:** `<video>` elements are discovered via MutationObserver and `processRoot()` (which discovers videos in both the document and shadow roots), then sampled via canvas frame capture.
Paused videos with loaded data (`readyState>=2`) are captured once (`nsfwPausedFrame`).

**Canvas/WebGL:** `<canvas>` elements are discovered (`watchCanvas`, `startCanvasSampling`);
in-page `toDataURL` sampling on the normal 3s cadence with static-frame dedup;
tainted 2D canvas → unclassifiable; WebGL without `preserveDrawingBuffer` is
best-effort (blank frame reads as SFW).

**data: URIs:** classified now (offscreen fetch handles them natively);
payloads above `DATA_URL_MAX` (4 MB chars) are skipped and left visible; the
1x1-placeholder natural-size gate still applies. A small data: placeholder
keeps a src observer armed (`nsfwSwapWatch`) and a later real src is re-routed
via `routeImg()`. Offscreen never caches data: verdicts (memory).

**blob: images:** `watchBlobImg` captures in-page (decode → 2048px canvas → JPEG
→ `CLASSIFY_FRAME` kind `"blobimg"`), one-shot; tainted/capture failure → unclassifiable.

**Animated formats:** `ANIMATED_RE` (gif|webp|apng), frame sampling via ImageDecoder
at t=0/1/3s; CORS/network fetch failure falls back to offscreen URL path (`consider()`);
single-frame (static) sources stop after one sample; animated WebP/APNG routed to sampler.
Extensionless/unknown-type animated GIFs classify frame 1 only.

### Tier 3 — Escalation: **removed in v1**

The old strike-based page/domain escalation is replaced by §4 explicit URL
blocking; no Tier 3 code is planned.

## 6. Components

```mermaid
graph LR
    subgraph Content["content.js — per frame, document_start, all_frames"]
        OBS[Observers: Mutation + Intersection + History]
        BLUR[Pre-blur / occlude / reveal]
        VID[Video + GIF sampler: canvas / ImageDecoder]
    end
    subgraph BG["background.js — service worker"]
        RT[Message router + per-request ports<br>retry-safe on worker death]
        DNR[DNR manager: chunked static rules,<br>dynamic user-block rules]
        ST[storage: prefs, user-blocks, stats, audit]
    end
    subgraph OFF["offscreen.js — one per session, outlives worker"]
        IMG[image ONNX session + pool]
        Q[priority queues]
    end
    DB[(IndexedDB: verdict cache w/ model version, list meta)]
    Content <-->|protocol| BG
    BG <-->|internal| OFF
    BG --> DB
    OFF --> DB
    BG --> DNR
    UI[popup / options / blocked.html] <--> BG
```

- **content/** — 6 ordered classic-script files (`core` → `occlusion` → `discovery` → `sampler` → `backgrounds` → `init`) sharing one global scope; split from the former single `content.js`.
- **background.js** — routing, DNR management (static chunks + user-block rules),
  stats. **Worker-death recovery:** ports sever when the worker dies; content
  scripts detect `onDisconnect`, re-send in-flight `reqId`s (idempotent —
  verdict cache dedupes), and background rebuilds user-block rule state from
  `chrome.storage`. No keepalive heartbeat until a measured cold-start
  problem exists.
- **offscreen.js** — persists across worker termination. On worker wake:
  `runtime.getContexts()` → **reuse the doc if present, create only if
  missing**; the creation path must also handle "doc vanished" (race with
  close/termination).
- **popup** — mode toggle, per-site status, today's block count, create/remove user-blocks.
- **options** — user-blocks live list with one-click removal, strict/standard,
  thresholds, audit + config-change log, list version, storage usage.
- **blocked.html** — block UI (domain, reason; no "proceed anyway" in strict).

## 7. Message protocol (v1)

Content → background:
- `{type:"CLASSIFY_URL", reqId, url, meta:{w,h,alt,caption,flags}}` — used for
  http(s), data:, and poster URLs.
- `{type:"CLASSIFY_FRAME", reqId, videoId, dataUrl, kind, ts}` — used for video,
  gif, canvas, bg, and blobimg frames. `kind` distinguishes the source.
- `{type:"MEDIA_STATE", videoId, state}` (`playing|paused|removed`)

Background → content:
- `{type:"VERDICT", reqId, verdict:"SFW|NSFW|NSFL|SUSPECT|UNCLASSIFIABLE", probs, source:"image|video|gif|cache", modelVersion}`
- `{type:"CONFIG", enabled, mode, thresholds}` (pushed on change)

Retry semantics: content scripts re-send an in-flight `CLASSIFY_*` with the
**same `reqId`** after a port disconnect; background treats classification as
idempotent per `reqId` (verdict cache). Offscreen messages stay internal
(`target:"offscreen"`, `CLASSIFY_IMAGE`).

## 8. Storage schema

- `chrome.storage.local`:
  - `prefs {enabled, mode, thresholds{nsfw,nsfl}, video{cadenceMs}, userBlocklist[], listVersion}`
  - `stats {blockedToday, totalBlocked, byDomain{}}`
  - `auditLog[] {ts, kind:"user-block-add|user-block-remove|config-change", url?, details}`
- IndexedDB `pornblock-db`:
  - `verdictCache {key: `${modelVersion}:${kind}:${normalizedUrl}` → {probs, verdict, at}}`
    (TTL 7 d, cap ~5k, LRU) — **model version in the key** so model updates
    invalidate cleanly
  - `listMeta {sources, fetchedAt, counts}`

## 9. Bundle budget

| Asset | Size | Status |
|---|---|---|
| image model (image-safety-classifier-xs) | 13 MB | shipped |
| ort.min.js + wasm binaries | ~36 MB | shipped; see §10 wasm decision |
| text model (Xenova/toxic-bert int8) | 22.8 MB | **dropped for v1** (no text model in v1) |
| vocab.txt | 231 KB | deferred with model |
| DNR rulesets (~77k domains, batched) | ~9 MB JSON | planned |
| **Total (current plan)** | **~58 MB** | before optional trim/download |

Wasm size is the open question (§10): if the jsep binary is what loads, the
decision is GPU speed vs a smaller CPU-only bundle — and **first-run model
download with consent** is on the table to shrink the shipped package.

## 10. Runtime & platform — hypotheses to verify [VERIFY]

1. **Offscreen lifecycle:** doc outlives SW termination; on wake,
   `getContexts()` → reuse if present, create only if missing; handle
   "doc is gone" in the same code path.
2. **Worker death severs ports:** retry-in-flight via same `reqId` (§7);
   rebuild §4 state from storage. No heartbeat until measured.
3. **pool(3) may be moot:** with WebGPU the queue serializes anyway; on wasm
   one JS context is effectively sequential (single offscreen doc means
   parallelism needs in-doc workers or threaded wasm). **Benchmark on a
   machine without WebGPU before restructuring.**
4. **Threaded wasm (shipped):** `offscreen.html` sets `COOP: same-origin` +
   `COEP: credentialless` via meta tags so the doc is cross-origin isolated
   and `SharedArrayBuffer` is exposed; `offscreen.js` then sets
   `numThreads = hardwareConcurrency` (falls back to 1 if isolation isn't
   active). **`credentialless`, not `require-corp`:** `require-corp` would
   block the cross-origin image `fetch()`es in `classifyUrl`. Verify in
   Chrome that `crossOriginIsolated` is true (logged at offscreen start).
5. **Which wasm binary loads** (jsep vs plain): verify at runtime (resource
   timing). Decision: GPU speed vs smaller CPU-only bundle; consider
   first-run model download with consent.
6. **Permissions:** `host_permissions: <all_urls>` triggers the "read and
   change all your data" warning; the local-only promise goes next to it in
   the store listing.
Inference models and ONNX runtime load per incognito SW context (one 2-worker pool per context), using ~2× memory only while an incognito window is open.
8. **Licensing:** confirm license tags before shipping —
   `image-safety-classifier-xs` (HF repo) and StevenBlack hosts (repo license); `Xenova/toxic-bert` conversion is dropped for v1, so its license check is no longer needed.

## 11. Product honesty

- **Lockable strict mode — what we can and can't do.** An extension cannot
  prevent its own removal or disablement. We offer: passcode/delay on
  strict-mode and settings changes, a config-change audit log, and an
  **opt-in** shareable report for an accountability partner. The UI says this
  plainly. Real tamper resistance requires managed/force-install policy
  (enterprise) — out of scope, documented as such.
- **Removal alerts:** require `setUninstallURL` + a server, which breaks
  local-only. If ever built: explicit opt-in. Deferred.
- **Scope:** Chrome desktop. Chrome on Android does not support extensions —
  stated in listing and docs.

## 12. Known limitations

- Extensionless/unknown-type animated GIFs classify frame 1 only.
- Post-discovery background toggles: style/class changes to `background-image`
  after discovery are not re-classified.
- WebGL blank-frame reads (without `preserveDrawingBuffer`).
- DRM/EME is unreadable.
- Cross-origin `<video>` with no classifiable poster: frames taint the capture canvas (SecurityError), so content cannot be classified — left visible; only its poster/thumbnail URL (offscreen fetch) can catch it.
- iframes are out of scope.
- Extensionless blob animated formats capture one frame.

## 13. Build order

1. ~~Write the strike spec (§4) into the architecture doc.~~ **(done — superseded: §4 is now explicit URL blocking)**
2. **Tier 0:** batched, validated, chunked rulesets; block page; runtime
   chunk-enable + count verification.
3. ~~**Evaluation bench**~~ cancelled — trust the model creator's published evaluation; tune only on observed misses.
4. **Wasm / model-size decision** with real measurements (§10.3–10.5).
5. **Next: Video/GIF sampling** feeding element occlusion (no page meter) and
   **Explicit URL blocking (§4)** in the popup.

## 14. Open decisions

- Default mode: strict vs standard (recommend standard + prominent strict
  toggle; recovery users flip it themselves).
- Popularity source for chunk ordering: Tranco vs Cloudflare Radar.
- User-block matching: urlFilter vs regexFilter (v1 ships main_frame-only).
- Whether any secondary blocklist sources join StevenBlack (must pass
  validation; more lists ≠ better if they add junk).
- Licensing confirmations before ship (§10.7).