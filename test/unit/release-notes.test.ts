// scripts/release-notes.mjs: the release workflow's notes are the version's CHANGELOG section with relative links
// pointing at the tag's files (links to blob/, images to raw/), whatever form the links take.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts", "release-notes.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pia-release-notes-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function notes(version: string, changelog?: string): { status: number | null; stdout: string; stderr: string } {
  const args = [SCRIPT, version, "o/r", `v${version}`];
  if (changelog !== undefined) {
    const file = path.join(tmp, `CHANGELOG-${version}.md`);
    fs.writeFileSync(file, changelog);
    args.push(file);
  }
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const BLOB = "https://github.com/o/r/blob/v9.9.9/";
const RAW = "https://github.com/o/r/raw/v9.9.9/";

const CHANGELOG = `# Changelog

## [Unreleased]

## [9.9.9] - 2026-12-31

- [a](docs/a.md), [b](docs/b.md "Title"), [c](./c.md 'T'), [sp](<docs/with space.md>), [\`SECURITY.md\`](SECURITY.md)
- ![shot](media/x.png "Shot") and [![badge](media/b.png)](docs/z.md)
- \`[code](docs/no.md)\` and \`\`[more \`code\`](no2.md)\`\`
- [x](https://example.com/a), [m](mailto:a@example.com), [h](#anchor), [p](//cdn.example/x), <https://example.com>
- [issues](../../issues), [r1][one], [r2], ![pic][img]
- <a href="docs/h.md">h</a> <img src="media/i.png" alt="">

\`\`\`md
[fenced](docs/fenced.md)
\`\`\`

[one]: docs/one.md "One"
[r2]: <docs/two.md>
[img]: media/pic.png
[ext]: https://example.com/ext

## [9.9.8] - 2026-01-01

- [older](docs/older.md)

[Unreleased]: https://github.com/o/r/compare/v9.9.9...HEAD
[9.9.9]: https://github.com/o/r/compare/v9.9.8...v9.9.9
[9.9.8]: https://github.com/o/r/releases/tag/v9.9.8
`;

describe("release notes", () => {
  it("takes the version's section only", () => {
    const { status, stdout } = notes("9.9.9", CHANGELOG);
    expect(status).toBe(0);
    expect(stdout.startsWith("- [a](")).toBe(true);
    expect(stdout).not.toContain("older");
    expect(stdout).not.toContain("Unreleased");
  });

  it("points relative links at the tag and images at the raw files", () => {
    const { stdout } = notes("9.9.9", CHANGELOG);
    expect(stdout).toContain(`[a](${BLOB}docs/a.md)`);
    expect(stdout).toContain(`[b](${BLOB}docs/b.md "Title")`);
    expect(stdout).toContain(`[c](${BLOB}c.md 'T')`);
    expect(stdout).toContain(`[sp](<${BLOB}docs/with%20space.md>)`);
    expect(stdout).toContain(`[\`SECURITY.md\`](${BLOB}SECURITY.md)`);
    expect(stdout).toContain(`![shot](${RAW}media/x.png "Shot")`);
    expect(stdout).toContain(`[![badge](${RAW}media/b.png)](${BLOB}docs/z.md)`);
    expect(stdout).toContain("[issues](https://github.com/o/r/issues)");
    expect(stdout).toContain(`<a href="${BLOB}docs/h.md">`);
    expect(stdout).toContain(`<img src="${RAW}media/i.png"`);
  });

  it("rewrites reference definitions, as images when an image uses them", () => {
    const { stdout } = notes("9.9.9", CHANGELOG);
    expect(stdout).toContain(`[one]: ${BLOB}docs/one.md "One"`);
    expect(stdout).toContain(`[r2]: <${BLOB}docs/two.md>`);
    expect(stdout).toContain(`[img]: ${RAW}media/pic.png`);
    expect(stdout).toContain("[ext]: https://example.com/ext");
  });

  it("leaves absolute links, anchors, code spans and fenced code alone", () => {
    const { stdout } = notes("9.9.9", CHANGELOG);
    for (const kept of [
      "[x](https://example.com/a)",
      "[m](mailto:a@example.com)",
      "[h](#anchor)",
      "[p](//cdn.example/x)",
      "<https://example.com>",
      "`[code](docs/no.md)`",
      "``[more `code`](no2.md)``",
      "[fenced](docs/fenced.md)",
    ]) {
      expect(stdout).toContain(kept);
    }
  });

  it("leaves out the headings' link definitions at the end of the file", () => {
    const { status, stdout } = notes("9.9.8", CHANGELOG);
    expect(status).toBe(0);
    expect(stdout).toBe("- [older](https://github.com/o/r/blob/v9.9.8/docs/older.md)\n");
  });

  it("fails for a version without a section", () => {
    const { status, stderr } = notes("1.2.3", CHANGELOG);
    expect(status).toBe(1);
    expect(stderr).toContain("## [1.2.3]");
  });

  it("handles every released section of CHANGELOG.md", () => {
    const changelog = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
    const versions = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\] - \d{4}-\d{2}-\d{2}$/gm)].map(
      (m) => m[1] as string,
    );
    expect(versions).toContain("0.1.0");
    for (const version of versions) {
      const { status, stdout } = spawnSync(process.execPath, [SCRIPT, version, "o/r", `v${version}`], {
        encoding: "utf8",
      });
      expect(status).toBe(0);
      // No relative link is left: every inline link or image target is absolute or an anchor.
      for (const m of stdout.matchAll(/\]\(\s*<?([^\s)>]+)/g)) {
        expect(m[1]).toMatch(/^(?:https:\/\/|mailto:|#)/);
      }
    }
    const first = spawnSync(process.execPath, [SCRIPT, "0.1.0", "o/r", "v0.1.0"], { encoding: "utf8" }).stdout;
    expect(first).toContain("(https://github.com/o/r/blob/v0.1.0/docs/security-audit.md)");
    expect(first).toContain("(https://github.com/o/r/blob/v0.1.0/SECURITY.md)");
  });
});
