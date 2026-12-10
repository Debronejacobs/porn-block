#!/usr/bin/env bun
// Build script: copies src/ to dist/, bundles offscreen.js with file-type.
import { cpSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { build } from "bun";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, "dist");
const srcDir = resolve(__dirname, "src");

// Clean and copy src/
rmSync(outDir, { recursive: true, force: true });
cpSync(srcDir, outDir, { recursive: true });

// Bundle offscreen.js with file-type inlined (IIFE for browser)
const bundleResult = await build({
  entrypoints: [resolve(srcDir, "offscreen.js")],
  outdir: outDir,
  format: "iife",
  target: "browser",
  minify: false,
  sourcemap: "none",
});

if (bundleResult.success) {
  // Bun writes IIFE bundles directly to outdir; verify the output exists
  const bundledPath = resolve(outDir, "offscreen.js");
  if (!existsSync(bundledPath)) {
    // Fallback: copy original if bundling didn't produce output
    writeFileSync(bundledPath, readFileSync(resolve(srcDir, "offscreen.js"), "utf8"));
  }
} else {
  // Log diagnostics on failure
  for (const diagnostic of bundleResult.diagnostics || []) {
    console.error("  []", diagnostic.message);
  }
  process.exit(1);
}

// Post-copy validation
try {
  JSON.parse(readFileSync(resolve(outDir, "manifest.json"), "utf8"));
} catch (e) {
  throw new Error("dist/manifest.json is not valid JSON: " + e.message);
}
if (!existsSync(resolve(outDir, "vendor/model.onnx"))) {
  throw new Error("dist/vendor/model.onnx is missing");
}
if (!existsSync(resolve(outDir, "vendor/ort.min.js"))) {
  throw new Error("dist/vendor/ort.min.js is missing");
}
if (!existsSync(resolve(outDir, "rules/porn-1.json"))) {
  throw new Error("dist/rules/porn-1.json is missing");
}

// Verify offscreen bundle contains file-type
const offscreenContent = readFileSync(resolve(outDir, "offscreen.js"), "utf8");
if (!offscreenContent.includes("fileTypeFromBuffer")) {
  console.warn("Warning: bundled offscreen.js may not include file-type properly");
}

// Report per-file sizes
console.log("Build complete -> dist/");
const bundledPath = resolve(outDir, "offscreen.js");
if (existsSync(bundledPath)) {
  const stats = Bun.file(bundledPath);
  const content = await stats.text();
  console.log(`  offscreen.js: ${(content.length / 1024).toFixed(1)}KB (${content.split('\n').length} lines)`);
}