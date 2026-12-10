
css
:root {
  --cobalt: #1544EC;        /* the one accent */
  --cobalt-deep: #0E34C2;
  --cobalt-soft: #EEF3FF;
  --cobalt-tint: rgba(21,68,236,.10);
  --ink: #0B0D12;           /* near-black text */
  --ink-secondary: #525866;
  --ink-muted: #6C7382;
  --surface: #FFFFFF;
  --surface-subtle: #F7F8FB;
  --border: #E6E9F0;
  --radius-card: 22px;  --radius-console: 16px;
  --font-serif: "Playfair Display";   /* display/hero only */
  --font-sans: "Inter";               /* everything else */
  --font-mono: "JetBrains Mono";      /* data, code, logs */
  --max-w: 1200px;
}
Beyond tokens, its four signature moves:

One color. Cobalt blue carries the entire brand; everything else is ink-on-white neutrals. No gradients, no rainbow feature icons.
Editorial serif + clean sans. Playfair Display only for hero headlines and big moments; Inter does all the work; JetBrains Mono marks anything factual (URLs, stats, logs).
"Calm" as the verbal brand. "Calm automation." "Calm pricing that scales with runs." "Bring calm automation to every team." Verb-verb section titles ("Verify and route"). Proof-chips like "14-day rolling · verified", "99.9%".
The live embedded demo. The landing page doesn't describe the product — it runs it: trigger → workflow steps → recent-runs table → analytics → version history, right in the page.
2. Why this is the right foundation for a porn blocker
Compare with what we just looked at: BlockerX's paywall is orange, cloud clip-art, crown emojis, and a fake 2-minute countdown. That's the visual language of the entire category — consumer, pushy, scammy. Your product's actual differentiation (local-only, ML-accurate, honest pricing) needs a visual register that signals it, and Alden's is exactly that: modern, quiet, professional, trustworthy.

And the emotional fit is better than in the original: Alden sells "calm automation" — you're selling calm itself. The promise of your product is a calmer browser and a calmer mind. "Calm protection" is your two-word brand.

3. The translated brand foundation
Palette — keep it nearly 1:1, add verdict semantics:

Token
Value
Use
Primary	Cobalt #1544EC	Brand, primary buttons, pipeline highlights, safe verdicts
Primary-deep	#0E34C2	Hero background, hover states
Verdict-block	A single restrained red (e.g. #D6453D)	Only on block verdicts and the block page — never decorative
Verdict-safe	Cobalt or a calm green	Allowed/insight UI
Neutrals	#0B0D12 ink / #F7F8FB subtle / #E6E9F0 borders	Everything else

Key decision: the blocker's UI is not red. Red = punishment, and your positioning is non-judgmental. Cobalt is the brand; red appears only where a block actually happened.

Typography — same three-role system:

Playfair Display: landing hero, pricing headline, and — this is the good one — the block page. When someone hits their block page at 1am, an editorial serif headline ("You wrote yourself a note for exactly this moment.") lands with a weight that Inter never will. That page is your brand's most-visited page; treat it like a book cover, not an error screen.
Inter: all settings, onboarding, dashboard.
JetBrains Mono: URLs, domains, counts, streak numbers, pipeline logs. Mono = "this is a fact, verbatim."
Tone of voice — steal the patterns, not the words:

Headline formula: "Protection that stays out of your way." / "Blocking that adapts to every site you open." (mirrors "Automation that adapts to every team")
Section titles, verb-verb: "Detect and decide", "Watch and report", "Lock and cooldown"
Proof-chips in mono: "runs on-device · nothing leaves your browser", "3 tiers · 0 cloud calls", "list refreshed · 2h ago"
The one word you repeat: calm. "Calm blocking. Calm pricing. Calm browser."
Explicitly banned: shame language, "fight your addiction" heroics, countdown timers, exclamation marks.
Components — direct mappings from their patterns to your product:

Alden component
Your product
Live workflow demo (trigger → steps → verdict)	Live pipeline demo: type any URL in the landing-page hero, watch it flow List → Text tier → Vision tier with per-stage verdicts, all client-side. Nobody in this category shows their classifier working; you can. This is your hero.
"Recent runs" table	Block log / activity feed (domain, time, tier that caught it, verdict)
"Workflow analytics"	Your stats page: streak, blocks/week chart, top triggers, time reclaimed
"Published versions"	Blocklist version history — you already have list-refresh; showing "v41 · 2h ago · +212 domains" like Alden shows deploys turns infrastructure into a trust feature
"Execution settings"	Your settings page pattern: console-panel cards, 16px radius, mono values
"Connect → Guard → Ship" 3-step	Your onboarding: "Install → Set your why → Lock it in"
3-tier pricing, calm headline	Free / Plus / Partner — headline: "Calm pricing. Blocking stays free."
Solid cobalt hero	Solid cobalt hero, serif headline, one proof-chip

Structure for the landing page (Alden beat-for-beat): nav → cobalt hero with live pipeline demo → "Recent blocks" table → protection analytics (streak/stats) → list version history → how it works (3-step) → use-case sections (for yourself / with a partner / parents later) → calm pricing → footer.

4. Two things not to copy
The 900px parallax hero with photo layers — heavy and gimmicky; keep the solid-cobalt hero but let the live demo be the visual.
Nothing else. Honestly, this reference is unusually well-matched — the more literally you follow it, the more your product will look like it belongs to a different (better) category than BlockerX.
The strategic summary: BlockerX looks like a diet-pill ad; you should look like Linear. Same product category, completely different trust register — and your local-only architecture makes every "calm, honest, on-device" claim in the copy literally true.