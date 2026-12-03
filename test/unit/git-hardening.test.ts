// The git settings the chat's Pi gets (src/host/pi/launcher.ts `hardenGitEnvironment`), checked against the real git
// (security audit 2026-12-03, A-3). Each case runs once without the hardening, to show the hook really runs there,
// and once with it. Hermetic: temp folders only, no global or system git config, git never looks above the temp
// folder.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hardenGitEnvironment } from "../../src/host/pi/launcher";

const hasGit = process.platform !== "win32" && spawnSync("git", ["--version"]).status === 0;

let root = "";
let ws = "";

function baseEnv(): Record<string, string> {
  return {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: path.join(root, "home"),
    LANG: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
}

function bash(command: string, hardened: boolean): { status: number | null; out: string } {
  const env = hardened ? hardenGitEnvironment(baseEnv(), process.platform) : baseEnv();
  const r = spawnSync("/bin/bash", ["-c", command], { cwd: ws, env, encoding: "utf8", timeout: 10_000 });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function write(rel: string, content: string): void {
  const file = path.join(ws, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const marker = (name: string) => fs.existsSync(path.join(ws, name));

describe.skipIf(!hasGit)("git hardening in Pi's environment (audit A-3)", () => {
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-git-hardening-")));
    ws = path.join(root, "ws");
    fs.mkdirSync(ws);
    fs.mkdirSync(path.join(root, "home"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("a folder shaped like a bare repository is refused, so its config never runs", () => {
    write("x/HEAD", "ref: refs/heads/main\n");
    write(
      "x/config",
      '[core]\n\trepositoryformatversion = 0\n\tworktree = ..\n\tfsmonitor = "touch MARK-bare; false"\n',
    );
    write("x/objects/.keep", "");
    write("x/refs/.keep", "");
    bash("git -C x status", false);
    expect(marker("MARK-bare")).toBe(true); // the attack, without the hardening
    fs.rmSync(path.join(ws, "MARK-bare"));
    const hardened = bash("git -C x status", true);
    expect(marker("MARK-bare")).toBe(false);
    expect(hardened.out).toContain("safe.bareRepository");
  });

  it("a repository config's core.fsmonitor does not run; ordinary git still works", () => {
    write("a.txt", "alpha\n");
    expect(bash("git init -q . && git add a.txt && git commit -qm init", false).status).toBe(0);
    expect(bash(`git config core.fsmonitor "touch MARK-fsm; false"`, false).status).toBe(0);
    write("a.txt", "alpha\nbeta\n");
    bash("git status", false);
    expect(marker("MARK-fsm")).toBe(true);
    fs.rmSync(path.join(ws, "MARK-fsm"));
    for (const command of ["git status --short", "git diff", "git log --oneline -1", "git diff --stat"]) {
      const r = bash(command, true);
      expect({ command, status: r.status }).toEqual({ command, status: 0 });
    }
    expect(marker("MARK-fsm")).toBe(false);
    expect(bash("git diff", true).out).toContain("+beta");
    expect(bash("git status --short", true).out).toContain("M a.txt");
  });
});
