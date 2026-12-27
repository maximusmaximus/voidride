#!/usr/bin/env node
import { readdirSync, statSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assetsDir = join(root, "dist", "assets");
const MAX_JS_BYTES = 250 * 1024;
const MAX_CSS_BYTES = 80 * 1024;

if (!existsSync(assetsDir)) {
  console.error("dist/assets not found — run npm run build first.");
  process.exit(1);
}

let jsBytes = 0;
let cssBytes = 0;
for (const name of readdirSync(assetsDir)) {
  const sz = statSync(join(assetsDir, name)).size;
  if (name.endsWith(".js")) jsBytes += sz;
  if (name.endsWith(".css")) cssBytes += sz;
}

console.log(`Bundle budget: JS=${(jsBytes / 1024).toFixed(1)}KB/${MAX_JS_BYTES / 1024}KB, CSS=${(cssBytes / 1024).toFixed(1)}KB/${MAX_CSS_BYTES / 1024}KB`);
if (jsBytes > MAX_JS_BYTES || cssBytes > MAX_CSS_BYTES) {
  console.error("Bundle budget exceeded!");
  process.exit(1);
}
