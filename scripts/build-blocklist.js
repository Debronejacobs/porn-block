#!/usr/bin/env bun
/**
 * Build-time blocklist baseline generator.
 * Run at release time: `bun run scripts/build-blocklist.js`
 * Outputs: src/rules/porn.json (static rulesets) + src/rules/meta.json (metadata)
 */

import { $ } from "bun";
import { writeFileSync, mkdirSync, existsSync } from "fs";
import { join, resolve } from "path";

const STEVENBLACK_PORN_ONLY = 
  "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/porn-only/hosts";

const BATCH_SIZE = 800;           // domains per rule (500–1000)
const CHUNK_SIZE = 25000;         // domains per ruleset (~25k)
const RULE_ID_BASE = 1_000_000;   // synced dynamic rules start here (avoid learned/user)

function parseHosts(text) {
  const domains = new Set();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    const candidate = parts[parts.length - 1].toLowerCase().trim();
    if (!candidate) continue;
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(candidate)) {
      const clean = candidate.replace(/^\.+/, "");
      try {
        const ascii = new URL(`http://${clean}`).hostname;
        domains.add(ascii);
      } catch {
        // invalid hostname, skip
      }
    }
  }
  return Array.from(domains).sort();
}

function batchDomains(domains, batchSize) {
  const batches = [];
  for (let i = 0; i < domains.length; i += batchSize) {
    batches.push(domains.slice(i, i + batchSize));
  }
  return batches;
}

/**
 * DNR rules without an explicit resourceTypes condition match everything
 * EXCEPT main_frame (documented behavior). To block page navigations we emit
 * a paired redirect rule per batch, restricted to main_frame, that sends the
 * user to our blocked page instead of Chrome's generic error.
 */
function buildRules(batches) {
  const rules = [];
  let ruleId = 1;
  for (const batch of batches) {
    rules.push({
      id: ruleId++,
      priority: 1,
      action: { type: "block" },
      condition: { requestDomains: batch }
    });
    rules.push({
      id: ruleId++,
      priority: 2,
      action: {
        type: "redirect",
        redirect: { extensionPath: "/blocked.html" }
      },
      condition: { requestDomains: batch, resourceTypes: ["main_frame"] }
    });
  }
  return rules;
}

function chunkBatches(batches, chunkSize) {
  const chunks = [];
  let currentChunk = [];
  let currentCount = 0;
  for (const batch of batches) {
    if (currentCount + batch.length > chunkSize && currentCount > 0) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentCount = 0;
    }
    currentChunk.push(batch);
    currentCount += batch.length;
  }
  if (currentChunk.length > 0) chunks.push(currentChunk);
  return chunks;
}

async function main() {
  const root = resolve(import.meta.dir, "..");
  const srcDir = join(root, "src");
  const rulesDir = join(srcDir, "rules");
  const vendorDir = join(srcDir, "vendor");

  mkdirSync(rulesDir, { recursive: true });
  mkdirSync(vendorDir, { recursive: true });

  console.log("[build-blocklist] Fetching StevenBlack porn-only list...");
  const response = await fetch(
    "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/porn-only/hosts",
    { cache: "no-store" }
  );
  if (!response.ok) {
    throw new Error(`Fetch failed: ${response.status}`);
  }
  const text = await response.text();
  const domains = parseHosts(text);
  console.log(`[build-blocklist] Parsed ${domains.length} unique domains`);

  const batches = batchDomains(domains, 800);
  const chunks = chunkBatches(batches, 25000);

  const rulesets = [];
  let totalRules = 0;

  for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
    const rules = buildRules(chunks[chunkIdx]);
    totalRules += rules.length;

    const rulesetId = `porn-${chunkIdx + 1}`;
    const rulesetPath = `rules/porn-${chunkIdx + 1}.json`;
    const rulesetFile = join(rulesDir, `porn-${chunkIdx + 1}.json`);

    writeFileSync(rulesetFile, JSON.stringify(rules)); // rulesets are minified for size
    rulesets.push({ id: rulesetId, enabled: true, path: rulesetPath });
    console.log(`  ruleset ${rulesetId}: ${rules.length} rules, ${chunks[chunkIdx].flat().length} domains`);
  }

  const meta = {
    version: new Date().toISOString().split("T")[0],
    generatedAt: new Date().toISOString(),
    sources: [{
      name: "StevenBlack/hosts porn-only",
      url: "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/porn-only/hosts",
      fetchedAt: new Date().toISOString(),
      count: domains.length
    }],
    rulesets,
    syncRuleIdRange: [1_000_000, 1_000_000 + 24000 - 1],
  };

  writeFileSync(join(rulesDir, "meta.json"), JSON.stringify(meta)); // baseline removed from meta because blocklist-sync.js reconstructs it from the rulesets
  console.log(`\n[build-blocklist] Done. ${totalRules} rules in ${chunks.length} rulesets.`);
  console.log(`  Output: ${rulesDir}/porn-*.json + meta.json`);
}

main().catch(e => {
  console.error("[build-blocklist] Failed:", e);
  process.exit(1);
});
