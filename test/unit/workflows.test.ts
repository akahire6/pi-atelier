// The GitHub workflows keep the hardening of the 2026-12-03 security audit (C-6): no persisted checkout token, no
// install scripts or shared cache in the release workflow, no publishing token on a command line.

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

const ROOT = path.resolve(__dirname, "../..");
type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> };
type Workflow = { jobs: Record<string, { steps?: Step[] }> };

function workflow(name: string): Workflow {
  return YAML.parse(fs.readFileSync(path.join(ROOT, ".github", "workflows", name), "utf8")) as Workflow;
}
const steps = (w: Workflow) => Object.values(w.jobs).flatMap((job) => job.steps ?? []);

describe("workflow hardening (audit C-6)", () => {
  for (const name of ["ci.yml", "release.yml", "pi-compat-nightly.yml"]) {
    it(`${name}: every checkout drops its token`, () => {
      const checkouts = steps(workflow(name)).filter((s) => s.uses?.startsWith("actions/checkout@"));
      expect(checkouts.length).toBeGreaterThan(0);
      for (const step of checkouts) expect(step.with?.["persist-credentials"]).toBe(false);
    });
  }

  it("release.yml: no npm cache, no install scripts, no token on a command line", () => {
    const all = steps(workflow("release.yml"));
    for (const step of all.filter((s) => s.uses?.startsWith("actions/setup-node@"))) {
      expect(step.with?.cache).toBeUndefined();
    }
    const installs = all.filter((s) => s.run?.includes("npm ci"));
    expect(installs.length).toBeGreaterThan(0);
    for (const step of installs) expect(step.run).toContain("--ignore-scripts");
    for (const step of all) {
      expect(step.run ?? "").not.toMatch(/-p\s+"?\$OVSX_PAT|--pat\s/);
    }
  });

  it("Dependabot keeps the actions current", () => {
    const config = YAML.parse(fs.readFileSync(path.join(ROOT, ".github", "dependabot.yml"), "utf8")) as {
      updates: { "package-ecosystem": string }[];
    };
    expect(config.updates.map((u) => u["package-ecosystem"])).toContain("github-actions");
  });
});
