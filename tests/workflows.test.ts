// Security review #65, finding 4: CI supply-chain hardening. Every GitHub
// Actions step is pinned to a full commit SHA (a tag can be moved), and every
// job runs with an explicit, least-privilege GITHUB_TOKEN.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.github/workflows");
const workflows = readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

/** The job names under `jobs:` (two-space-indented keys), and whether each sets `permissions:`. */
function jobs(text: string): Array<{ name: string; permissions: boolean }> {
  const body = text.slice(text.indexOf("\njobs:\n") + 7);
  const out: Array<{ name: string; permissions: boolean }> = [];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^  ([\w-]+):\s*$/);
    if (!m) continue;
    let permissions = false;
    for (let j = i + 1; j < lines.length && !/^  [\w-]+:\s*$/.test(lines[j]!); j++) {
      if (/^    permissions:/.test(lines[j]!)) permissions = true;
    }
    out.push({ name: m[1]!, permissions });
  }
  return out;
}

describe("GitHub Actions workflows (security review #65)", () => {
  it("has workflows to check", () => {
    expect(workflows.length).toBeGreaterThanOrEqual(3);
  });

  for (const file of workflows) {
    const text = readFileSync(path.join(dir, file), "utf8");

    it(`${file}: every action is pinned to a commit SHA, with its version noted`, () => {
      const uses = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/gm)];
      expect(uses.length).toBeGreaterThan(0);
      for (const [, ref, rest] of uses) {
        if (ref!.startsWith("./")) continue; // a local action is part of this repo
        expect(ref, `${file}: ${ref}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
        expect(rest, `${file}: ${ref} needs a "# vX.Y.Z" comment`).toMatch(/#\s*v\d+\.\d+\.\d+/);
      }
    });

    it(`${file}: every job has an explicit GITHUB_TOKEN scope`, () => {
      const topLevel = /^permissions:/m.test(text);
      for (const job of jobs(text)) {
        expect(topLevel || job.permissions, `${file}: job "${job.name}" has no permissions`).toBe(true);
      }
    });
  }
});
