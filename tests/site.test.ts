// The landing page (sandy.prathamesh.dev): the built site has every local file
// the page refers to, and the page loads nothing from other sites.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs script, no type declarations
import { buildSite } from "../scripts/build-site.mjs";

const out = mkdtempSync(path.join(tmpdir(), "sandy-site-"));
buildSite(out);
const html = readFileSync(path.join(out, "index.html"), "utf8");

afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("landing page", () => {
  it("every local src/href resolves to a file in the built site", () => {
    const refs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    const local = refs.filter((r) => !/^(?:https?:|mailto:|#)/.test(r));
    expect(local.length).toBeGreaterThan(3);
    for (const ref of local) {
      expect(existsSync(path.join(out, ref.split(/[?#]/)[0]!)), ref).toBe(true);
    }
  });

  it("loads nothing from other sites: no external scripts, styles, fonts or images", () => {
    // Links out are fine; resources fetched on page load are not.
    expect(html).not.toMatch(/<script[^>]+src=/);
    expect(html).not.toMatch(/<link[^>]+rel="stylesheet"/);
    expect(html).not.toMatch(/<img[^>]+src="https?:/);
    expect(html).not.toMatch(/@import|url\(\s*["']?https?:/);
  });

  it("every in-page anchor has a target", () => {
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) {
      expect(html, `#${id}`).toMatch(new RegExp(`id="${id}"`));
    }
  });
});
