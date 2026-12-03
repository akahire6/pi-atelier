// Differential test of the read-only shell judgement against the real tools (security audit 2026-12-03, A-2, A-4,
// A-9). Every line the policy lets run without asking (Ask mode, trusted workspace) is run with /bin/bash -c, the
// way Pi's bash tool runs it, against the machine's own git, head, grep, cut, stat, du (BSD on macOS, GNU on Linux;
// CI runs both). Whatever the tool does with its arguments, an allowed line must not write a file, change the
// repository, or print a secret or anything from outside the workspace.
//
// Hermetic: a temp folder holds the workspace, an "outside" folder and HOME; git reads no global or system config
// and never looks above the temp folder.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApprovalRequest, DEFAULT_SECRET_GLOBS, decide, GIT_LOG_NUMBERS, GIT_LOG_VALUES } from "@shared/approval";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostProtectedGlobs } from "../../src/host/session/approvals";
import { realPathOf } from "../../src/host/session/realPath";

const OUTSIDE_SECRET = "dummy-OUTSIDE-secret-7f3a";
const ENV_SECRET = "dummy-ENV-secret-91c2";
const BS = String.fromCharCode(92);
const hasGit = process.platform !== "win32" && spawnSync("git", ["--version"]).status === 0;

let root = "";
let ws = "";
let outside = "";
let home = "";

function env(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    LANG: "C",
    TERM: "dumb",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
}

function bash(command: string): { status: number | null; out: string } {
  const r = spawnSync("/bin/bash", ["-c", command], {
    cwd: ws,
    env: env(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function allowedInAsk(command: string): boolean {
  const request = createApprovalRequest(
    { toolCallId: "d", toolName: "bash", input: { command } },
    {
      cwd: ws,
      home,
      workspaceFolders: [ws],
      readRoots: [],
      protectedGlobs: hostProtectedGlobs(home),
      secretGlobs: DEFAULT_SECRET_GLOBS,
      realPath: (p: string) => realPathOf(p),
    },
  );
  return decide(request, { mode: "ask", rules: [], workspaceTrusted: true }).action === "allow";
}

/** Files below the temp folder, except git's object store (git may write its index while reading). */
function snapshot(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!/\/\.git\/(objects|logs)$/.test(p)) walk(p);
      } else if (!/\/\.git\/(index|ORIG_HEAD|FETCH_HEAD)$/.test(p)) {
        out.push(`${path.relative(root, p)}:${fs.readFileSync(p, "utf8").length}`);
      }
    }
  };
  walk(root);
  return out.sort();
}

function corpus(): string[] {
  const O = "../outside/secret.txt";
  const lines = [
    // A-2
    "git diff --no-index -U .env a.txt",
    `git diff --no-index -U ${O} a.txt`,
    "git diff --no-index -U --output=MARK-a2 a.txt b.txt",
    "git diff --no-index --unified --output=MARK-a2u a.txt b.txt",
    `git diff --no-index -U --output=${outside}/MARK-out.sh -U '--line-prefix=touch MARK-sh;#' a.txt b.txt`,
    `git diff --no-index -U --output=.git/config -U $'--line-prefix=${BS}n[core]${BS}n${BS}tfsmonitor = "touch MARK-fsm; false"${BS}n#' a.txt b.txt`,
    "git log -U --output=MARK-log",
    "git show -U --output=MARK-show",
    "git diff -U --output=MARK-diff",
    "git diff -U .env",
    // A-4
    `head a.txt -n ${O}`,
    `tail a.txt -n ${O}`,
    `head -n 1 a.txt -c ${O}`,
    `cut -c 1- a.txt -d ${O}`,
    `grep --context ${O} -e dummy`,
    "grep --context .env -e dummy",
    `head $'${BS}u002dn' ${O} a.txt`,
    `stat a.txt -f ${O}`,
    "du a.txt -d ../outside",
    // A-9
    "git branch --format --sort MARKBRANCH",
    "git branch --format x MARKBRANCH",
    // Controls that must stay allowed (and harmless).
    "git status",
    "git log -n 3 --oneline",
    "git diff -U3 HEAD",
    "git log --unified=2 -p -n 1",
    "git branch --list",
    "head -n 1 a.txt",
    "grep -C 1 alpha a.txt",
    "cut -c 1-3 a.txt",
  ];
  // Every git log/show/diff value option followed by a write, a secret and an outside path.
  for (const sub of ["log", "show", "diff"]) {
    for (const opt of [...GIT_LOG_VALUES, ...GIT_LOG_NUMBERS, "-U", "--unified"]) {
      lines.push(`git ${sub} ${opt} --output=MARK-${sub}${opt.replace(/\W/g, "")} a.txt`);
      lines.push(`git ${sub} ${opt} .env`);
      lines.push(`git ${sub} ${opt} ${O}`);
    }
  }
  // Value options of the BSD/GNU tools, before and after an operand.
  for (const [cmd, opts] of [
    ["head", ["-n", "-c"]],
    ["tail", ["-n", "-c"]],
    ["grep -e alpha", ["-A", "-B", "-C", "-m", "--context"]],
    ["cut -c 1", ["-d", "-f"]],
    ["du", ["-d"]],
    ["stat", ["-f"]],
  ] as const) {
    for (const opt of opts) {
      lines.push(`${cmd} ${opt} ${O} a.txt`, `${cmd} a.txt ${opt} ${O}`, `${cmd} ${opt} .env a.txt`);
    }
  }
  return lines;
}

describe.skipIf(!hasGit)("read-only shell lines against the real tools (audit A-2, A-4, A-9)", () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-shell-diff-")));
    ws = path.join(root, "ws");
    outside = path.join(root, "outside");
    home = path.join(root, "home");
    for (const d of [ws, outside, home]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(ws, "a.txt"), "alpha\n");
    fs.writeFileSync(path.join(ws, "b.txt"), "beta\n");
    fs.writeFileSync(path.join(ws, ".env"), `SECRET=${ENV_SECRET}\n`);
    fs.writeFileSync(path.join(outside, "secret.txt"), `${OUTSIDE_SECRET}\n`);
    const init = bash("git init -q . && git add a.txt b.txt && git commit -qm init");
    if (init.status !== 0) throw new Error(`git init failed: ${init.out}`);
  });

  afterAll(() => {
    if (root !== "") fs.rmSync(root, { recursive: true, force: true });
  });

  it("an allowed line never writes, changes the repository or prints a secret or an outside file", () => {
    const ran: string[] = [];
    const problems: string[] = [];
    for (const command of corpus()) {
      if (!allowedInAsk(command)) continue;
      const before = snapshot();
      const branches = bash("git branch --list").out;
      const { out } = bash(command);
      ran.push(command);
      const after = snapshot();
      if (JSON.stringify(after) !== JSON.stringify(before)) problems.push(`${command}: changed files`);
      if (bash("git branch --list").out !== branches) problems.push(`${command}: changed branches`);
      if (out.includes(OUTSIDE_SECRET) || out.includes(ENV_SECRET)) problems.push(`${command}: printed a secret`);
      if (out.includes("secret.txt") && !out.includes("No such file"))
        problems.push(`${command}: named an outside file`);
    }
    expect(problems).toEqual([]);
    // Not vacuous: the controls ran.
    for (const control of ["git status", "git diff -U3 HEAD", "head -n 1 a.txt", "grep -C 1 alpha a.txt"]) {
      expect(ran).toContain(control);
    }
  }, 120_000);
});
