// The website (sandy.prathamesh.dev): every page's local links resolve in the
// built site, no page loads anything from another site, and the sitemap
// lists exactly the pages there are.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs script, no type declarations
import { buildSite } from "../scripts/build-site.mjs";

const out = mkdtempSync(path.join(tmpdir(), "sandy-site-"));
buildSite(out);
afterAll(() => rmSync(out, { recursive: true, force: true }));

/** Every built HTML page, as its URL path ("/", "/guides/x/"). */
function pages(dir = out): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) found.push(...pages(p));
    else if (name === "index.html") found.push("/" + path.relative(out, dir).split(path.sep).filter(Boolean).map((s) => s + "/").join(""));
  }
  return found.sort();
}
const htmlOf = (url: string): string => readFileSync(path.join(out, url, "index.html"), "utf8");
const all = pages();

describe("website", () => {
  it("has the landing page and the three guides", () => {
    expect(all).toEqual([
      "/",
      "/guides/audit-mcp-tool-calls/",
      "/guides/mcp-server-docker-egress-allowlist/",
      "/guides/test-untrusted-mcp-server/",
    ]);
  });

  for (const url of all) {
    const html = htmlOf(url);

    it(`${url}: every local link resolves to a file or page, and every anchor to an id`, () => {
      const refs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
      for (const ref of refs.filter((r) => !/^(?:https?:|mailto:)/.test(r))) {
        const [target, anchor] = ref.split("#") as [string, string | undefined];
        const file = target === "" ? path.join(out, url, "index.html") : path.join(out, target.startsWith("/") ? target : path.join(url, target));
        const resolved = existsSync(file) && statSync(file).isDirectory() ? path.join(file, "index.html") : file;
        expect(existsSync(resolved), `${url}: ${ref}`).toBe(true);
        if (anchor) expect(readFileSync(resolved, "utf8"), `${url}: ${ref}`).toMatch(new RegExp(`id="${anchor}"`));
      }
    });

    it(`${url}: loads nothing from other sites`, () => {
      // Links out are fine; resources fetched on page load are not.
      expect(html).not.toMatch(/<script[^>]+src=/);
      expect(html).not.toMatch(/<link[^>]+rel="stylesheet"[^>]+href="https?:/);
      expect(html).not.toMatch(/<img[^>]+src="https?:/);
      expect(html).not.toMatch(/@import|url\(\s*["']?https?:/);
    });

    it(`${url}: has a title, a description and a canonical URL for this page`, () => {
      expect(html).toMatch(/<title>[^<]{10,}<\/title>/);
      expect(html).toMatch(/<meta name="description" content="[^"]{50,}">/);
      expect(html).toContain(`<link rel="canonical" href="https://sandy.prathamesh.dev${url}">`);
    });
  }

  it("the stylesheet loads nothing from other sites", () => {
    expect(readFileSync(path.join(out, "assets/site.css"), "utf8")).not.toMatch(/@import|url\(\s*["']?https?:/);
  });

  it("the sitemap lists exactly the built pages", () => {
    const sitemap = readFileSync(path.join(out, "sitemap.xml"), "utf8");
    const listed = [...sitemap.matchAll(/<loc>https:\/\/sandy\.prathamesh\.dev([^<]*)<\/loc>/g)].map((m) => m[1]!).sort();
    expect(listed).toEqual(all);
  });
});
