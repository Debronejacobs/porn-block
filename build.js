#!/usr/bin/env bun
// Everything in src/ is plain JS + static assets (no bundling needed).
// The build is just a verbatim copy into dist/, ready to load unpacked.
import { cpSync, rmSync } from "fs";
import { resolve } from "path";

const outDir = resolve(import.meta.dir, "dist");
rmSync(outDir, { recursive: true, force: true });
cpSync(resolve(import.meta.dir, "src"), outDir, { recursive: true });
console.log("Build complete -> dist/");
