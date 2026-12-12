#!/usr/bin/env node
// Assembles the landing page (sandy.prathamesh.dev) into an output folder:
// site/ as is, plus the images it uses from docs/assets, so they live in one
// place. Used by .github/workflows/pages.yml and by tests/site.test.ts.
//
//   node scripts/build-site.mjs [outDir]     (default: _site)
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Images the page uses: source in the repo → path in the built site. */
export const SITE_ASSETS = {
  "docs/assets/readme/sandy-icon.svg": "assets/sandy-icon.svg",
  "docs/assets/readme/sandy-run.png": "assets/sandy-run.png",
  "docs/assets/readme/report.png": "assets/report.png",
  "docs/assets/icon-256.png": "assets/icon-256.png",
  "docs/assets/social-preview.png": "assets/social-preview.png",
};

export function buildSite(outDir) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(path.join(root, "site"), outDir, { recursive: true });
  for (const [from, to] of Object.entries(SITE_ASSETS)) {
    mkdirSync(path.dirname(path.join(outDir, to)), { recursive: true });
    cpSync(path.join(root, from), path.join(outDir, to));
  }
  return outDir;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = path.resolve(process.argv[2] ?? path.join(root, "_site"));
  buildSite(out);
  console.log(`site built in ${out}`);
}
