import { mkdirSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeSavedStoreLinks } from "../src/worker/lib/store-links.mjs";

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

const read = (file) => {
  const path = resolve(srcDir, file);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
};
if (existsSync(resolve(srcDir, "catalog.json"))) {
  const catalog = mergeSavedStoreLinks(
    read("catalog.json"),
    read("platforms.json"),
    read("distribution-ledger.json"),
    read("spotify-links.json"),
  );
  writeFileSync(resolve(outDir, "catalog.json"), JSON.stringify(catalog, null, 2) + String.fromCharCode(10));
}
console.log("Prepared public/data/ JSON bundle for static & Pages builds.");
