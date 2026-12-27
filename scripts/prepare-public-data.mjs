#!/usr/bin/env node
import { mkdirSync, copyFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = resolve(root, "data");
const outDir = resolve(root, "public", "data");

mkdirSync(outDir, { recursive: true });
for (const file of ["catalog.json", "stats.json", "stats_history.json", "platforms.json", "sponsorships.json"]) {
  const from = resolve(srcDir, file);
  if (existsSync(from)) {
    copyFileSync(from, resolve(outDir, file));
  }
}
console.log("Prepared public/data/ JSON bundle for static & Pages builds.");
