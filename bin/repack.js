#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { transform } from "../src/index.js";

const args = process.argv.slice(2);
let input = null;
let output = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-o" || args[i] === "--output") output = args[++i];
  else if (args[i] === "-h" || args[i] === "--help") {
    console.log("usage: repack [input.js] [-o output.js]   (no input: read stdin)");
    process.exit(0);
  } else input = args[i];
}

const code = input ? readFileSync(input, "utf8") : readFileSync(0, "utf8");
const stats = { folds: 0 };
let out;
try {
  out = transform(code, stats);
} catch (e) {
  console.error(`repack: ${e.message}`);
  process.exit(1);
}
if (output) writeFileSync(output, out);
else process.stdout.write(out);
console.error(`repack: folded ${stats.folds} expression(s), ${code.length} -> ${out.length} bytes`);
