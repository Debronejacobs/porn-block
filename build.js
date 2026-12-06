#!/usr/bin/env bun
// Everything in src/ is plain JS + static assets (no bundling needed).
// The build is just a verbatim copy into dist/, ready to load unpacked.
import { cpSync, rmSync, existsSync, readFileSync } from "fs";
import { resolve } from "path";

const outDir = resolve(import.meta.dir, "dist");
rmSync(outDir, { recursive: true, force: true });
cpSync(resolve(import.meta.dir, "src"), outDir, { recursive: true });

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

console.log("Build complete -> dist/");