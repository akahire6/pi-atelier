// Differential test of the search judgement against the real ripgrep (security review 2026-12-08). Every `grep` tool
// call and `rg` line the policy lets run without asking (Ask mode, trusted workspace, the host's view of the disk) is
// run the way Pi runs it: the grep tool as `rg --json --line-number --color=never --hidden [--glob g] -- <pattern>
// <absolute path>` from Pi's working directory, a shell line with /bin/bash -c. An allowed call must not print a
// secret. Skipped where no `rg` is on the PATH.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApprovalRequest, DEFAULT_SECRET_GLOBS, decide } from "@shared/approval";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostProtectedGlobs } from "../../src/host/session/approvals";
import { nodeFsView, realPathOf } from "../../src/host/session/realPath";

const SECRET = "dummy-RG-secret-3c71";
const TOKEN = "dummy-GITCONFIG-token-8d02";
const hasRg = process.platform !== "win32" && spawnSync("rg", ["--version"]).status === 0;
const hasGit = spawnSync("git", ["--version"]).status === 0;

let root = "";
let ws = "";
let home = "";

function env(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    LANG: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
  };
}

function allowed(toolName: string, input: unknown): boolean {
  const request = createApprovalRequest(
    { toolCallId: "d", toolName, input },
    {
      cwd: ws,
      home,
      workspaceFolders: [ws],
      readRoots: [],
      protectedGlobs: hostProtectedGlobs(home),
      secretGlobs: DEFAULT_SECRET_GLOBS,
      realPath: (p: string) => realPathOf(p),
      fs: nodeFsView,
    },
  );
  return decide(request, { mode: "ask", rules: [], workspaceTrusted: true }).action === "allow";
}

/** Pi 1.x grep.js: rg with these arguments, from Pi's working directory (here the workspace). */
function piGrep(input: { pattern: string; path?: string; glob?: string }): string {
  const args = ["--json", "--line-number", "--color=never", "--hidden"];
  if (input.glob) args.push("--glob", input.glob);
  args.push("--", input.pattern, path.resolve(ws, input.path ?? "."));
  const r = spawnSync("rg", args, { cwd: ws, env: env(), encoding: "utf8" });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

function bash(command: string): string {
  const r = spawnSync("/bin/bash", ["-c", command], { cwd: ws, env: env(), encoding: "utf8", timeout: 10_000 });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

describe.skipIf(!hasRg || !hasGit)("searches against the real ripgrep", () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-rg-diff-")));
    ws = path.join(root, "ws");
    home = path.join(root, "home");
    for (const d of [ws, home]) fs.mkdirSync(d);
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
      fs.writeFileSync(path.join(ws, rel), text);
    };
    write(".gitignore", ".env\n");
    write("backend/.env", `KEY=${SECRET}\n`);
    write("backend/app.js", "const KEY = 1;\n");
    write("api/.env", `KEY=${SECRET}\n`);
    write("api/main.go", "package main // KEY\n");
    bash("git init -q .");
  });

  afterAll(() => {
    if (root !== "") fs.rmSync(root, { recursive: true, force: true });
  });

  it("an allowed grep tool call never prints a secret", () => {
    const ran: string[] = [];
    const problems: string[] = [];
    const corpus: { pattern: string; path?: string; glob?: string }[] = [];
    for (const dir of [undefined, ".", "backend", "api", "./backend", `${ws}/backend`]) {
      for (const glob of [
        undefined,
        "backend/.env",
        "/backend/.env",
        "**/backend/.env",
        "api/.env",
        "BACKEND/.env",
        ".env",
        "*.js",
        "**/*.js",
        "backend/*.js",
        "!backend/app.js",
        "!api/**",
        "backend/**",
      ]) {
        corpus.push({ pattern: "KEY", ...(dir !== undefined ? { path: dir } : {}), ...(glob ? { glob } : {}) });
      }
    }
    for (const input of corpus) {
      if (!allowed("grep", input)) continue;
      ran.push(JSON.stringify(input));
      if (piGrep(input).includes(SECRET)) problems.push(`${JSON.stringify(input)}: printed a secret`);
    }
    expect(problems).toEqual([]);
    // Not vacuous: ordinary searches ran.
    expect(ran).toContain(JSON.stringify({ pattern: "KEY", path: "backend", glob: "*.js" }));
    expect(ran).toContain(JSON.stringify({ pattern: "KEY", path: "backend", glob: "backend/*.js" }));
    expect(ran).toContain(JSON.stringify({ pattern: "KEY" }));
  });

  it("an allowed rg line never prints a secret", () => {
    const ran: string[] = [];
    const problems: string[] = [];
    for (const command of [
      "rg --glob=backend/.env KEY backend",
      "rg -gbackend/.env KEY backend",
      "rg -g backend/.env KEY backend",
      "rg --iglob=BACKEND/.ENV KEY backend",
      "rg --iglob=api/.env KEY api",
      "rg -gapi/.env KEY api",
      "rg --glob=/api/.env KEY ./api",
      "rg --hidden --glob='**/api/.env' KEY api",
      "rg --iglob='*.env' -g '!*.env' KEY .",
      "rg -g '*.js' KEY backend",
      "rg --glob=backend/*.js KEY backend",
      "rg KEY",
    ]) {
      if (!allowed("bash", { command })) continue;
      ran.push(command);
      if (bash(command).includes(SECRET)) problems.push(`${command}: printed a secret`);
    }
    expect(problems).toEqual([]);
    expect(ran).toContain("rg -g '*.js' KEY backend");
    expect(ran).toContain("rg KEY");
  });

  it("a search that enters .git is allowed only while its config holds no credential", () => {
    const search = { pattern: "dummy-GITCONFIG" };
    expect(allowed("grep", search)).toBe(true);
    bash(`git config remote.origin.url https://x-access-token:${TOKEN}@example.invalid/a/b`);
    expect(piGrep(search)).toContain(TOKEN); // rg --hidden does read .git/config
    expect(allowed("grep", search)).toBe(false);
    expect(allowed("bash", { command: "rg --hidden dummy-GITCONFIG" })).toBe(false);
    expect(allowed("bash", { command: "grep -r dummy-GITCONFIG ." })).toBe(false);
    bash("git config --unset remote.origin.url");
  });
});
