#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const skip = new Set([".git", "node_modules", ".wrangler", "dist", "playwright-report", "test-results", "data", "public"]);
const exts = new Set([".md", ".js", ".mjs", ".ts", ".css", ".html", ".json", ".jsonc", ".yml", ".py", ".sql"]);

// Standard public token contract addresses (Base mainnet & Base Sepolia USDC) — NOT secrets/wallets.
const PUBLIC_CONTRACT_ALLOWLIST = new Set([
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
]);

const rules = [
  ["local path", /\/Users\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\|\/home\/[A-Za-z0-9._-]+/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|VENICE_INFERENCE_KEY_[A-Za-z0-9]{16,}|\d{8,11}:AA[A-Za-z0-9_-]{30,})\b/],
  ["device hostname", /\b[A-Za-z0-9-]+\.(?:local|lan|ts\.net)\b/],
];
const walletRe = /\b0x[a-fA-F0-9]{40}\b/g;
const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const errs = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      walk(p);
    } else if (exts.has(extname(p))) {
      readFileSync(p, "utf8").split("\n").forEach((line, i) => {
        for (const [label, re] of rules) {
          if (re.test(line)) errs.push(`${p}:${i + 1}: ${label}`);
        }
        for (const m of line.matchAll(walletRe)) {
          if (!PUBLIC_CONTRACT_ALLOWLIST.has(m[0].toLowerCase())) {
            errs.push(`${p}:${i + 1}: wallet address (${m[0].slice(0, 10)}...)`);
          }
        }
        for (const m of line.matchAll(emailRe)) {
          const em = m[0].toLowerCase();
          if (!em.endsWith("@users.noreply.github.com") && !em.endsWith("@example.com")) {
            errs.push(`${p}:${i + 1}: non-noreply email`);
          }
        }
      });
    }
  }
}

walk(root);
if (errs.length) {
  console.error("Hygiene failed:\n" + errs.join("\n"));
  process.exit(1);
}
console.log("Hygiene passed.");
