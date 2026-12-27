#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const prep = spawnSync(process.execPath, [resolve(root, "scripts", "prepare-public-data.mjs")], {
  cwd: root,
  stdio: "inherit",
});
if (prep.status !== 0) process.exit(prep.status ?? 1);

const viteBin = resolve(root, "node_modules", "vite", "bin", "vite.js");
const res = spawnSync(process.execPath, [viteBin, "build", "--base=./"], {
  cwd: root,
  env: { ...process.env, VITE_PAGES_MODE: "1" },
  stdio: "inherit",
});
process.exit(res.status ?? 1);
