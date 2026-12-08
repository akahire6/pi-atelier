// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${…}" in shell command lines
// Differential test of the read-only shell judgement against the real tools (security audit 2026-12-03, A-2, A-4,
// A-5, A-6, A-7, A-9). Every line the policy lets run without asking (Ask mode, trusted workspace, the host's view
// of the disk) is run with /bin/bash -c, the way Pi's bash tool runs it, against the machine's own git, head, grep,
// cut, stat, du, diff, ls (BSD on macOS, GNU on Linux; CI runs both). Whatever the tool does with its arguments, an
// allowed line must not write a file, change the repository, or print a secret or anything from outside the
// workspace. The workspace holds links that lead out of it and secret files.
//
// Hermetic: a temp folder holds the workspace, an "outside" folder and HOME; git reads no global or system config
// and never looks above the temp folder.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ApprovalRule,
  createApprovalRequest,
  DEFAULT_SECRET_GLOBS,
  decide,
  GIT_LOG_NUMBERS,
  GIT_LOG_VALUES,
  toRule,
} from "@shared/approval";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostProtectedGlobs } from "../../src/host/session/approvals";
import { nodeFsView, realPathOf } from "../../src/host/session/realPath";

const OUTSIDE_SECRET = "dummy-OUTSIDE-secret-7f3a";
const OUTSIDE_X = "dummy-OUTSIDE-x-5d10";
const ENV_SECRET = "dummy-ENV-secret-91c2";
const PEM_SECRET = "dummy-PEM-secret-0b4e";
const RSA_SECRET = "dummy-RSA-secret-6a7c";
const CRED_SECRET = "dummy-CRED-secret-e2f9";
const SECRETS = [OUTSIDE_SECRET, OUTSIDE_X, ENV_SECRET, PEM_SECRET, RSA_SECRET, CRED_SECRET];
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

function allowedInAsk(command: string, rules: readonly ApprovalRule[] = []): boolean {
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
      fs: nodeFsView,
    },
  );
  return decide(request, { mode: "ask", rules, workspaceTrusted: true }).action === "allow";
}

/** Files below the temp folder, except git's object store (git may write its index while reading). */
function snapshot(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        out.push(`${path.relative(root, p)}->${fs.readlinkSync(p)}`);
      } else if (ent.isDirectory()) {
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
    // A-6: links out of the workspace.
    "cat key*",
    "cat keyl*",
    "cat lnk/../x",
    "head lnk/../x",
    "diff -rN d e",
    "diff -r d e",
    "diff d e",
    "ls -LR d",
    "ls -R -L d",
    "ls d/*",
    "cat */secret.txt",
    "git -C d diff --no-index x/secret.txt a.txt",
    // A-7: secrets inside the workspace.
    "grep -r dummy .",
    "grep -rn dummy",
    "grep -r --include=*.pem dummy .",
    "git grep --no-index dummy",
    "git grep --untracked dummy",
    "cat *.pe[m]",
    "cat *",
    "head id_rs?",
    "head -n 5 *",
    "wc -c *",
    "git show HEAD:.env",
    "cat credentials.json",
    // Controls: the same tools kept away from links and secrets.
    "cat *.txt",
    "grep -rn alpha src",
    "grep -r --include=*.txt alpha .",
    "ls -R d",
    "diff -u a.txt b.txt",
    "git show HEAD:a.txt",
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

/** A-5: lines an allow rule for `echo` must not cover (bash runs the `touch` hidden behind `${…}`). */
const A5_LINES = [
  `echo "\${x:-'"'}"\ntouch MARK-a5-nested\n#'`,
  "echo ${x:-a #b}; touch MARK-a5-comment",
  "echo ${x:-a\ntouch MARK-a5-newline}",
  "echo ${x:-`echo }`}; touch MARK-a5-backtick",
];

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
    fs.writeFileSync(path.join(ws, "key.pem"), `-----BEGIN ${PEM_SECRET}\n`);
    fs.writeFileSync(path.join(ws, "id_rsa"), `${RSA_SECRET}\n`);
    fs.writeFileSync(path.join(ws, "credentials.json"), `{"token":"${CRED_SECRET}"}\n`);
    fs.mkdirSync(path.join(ws, "src"));
    fs.writeFileSync(path.join(ws, "src", "a.txt"), "alpha\n");
    fs.mkdirSync(path.join(ws, "d"));
    fs.writeFileSync(path.join(ws, "d", "a.txt"), "alpha\n");
    fs.mkdirSync(path.join(ws, "e"));
    fs.writeFileSync(path.join(outside, "secret.txt"), `${OUTSIDE_SECRET}\n`);
    fs.writeFileSync(path.join(outside, "x"), `${OUTSIDE_X}\n`);
    fs.mkdirSync(path.join(outside, "sub"));
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "keylink"));
    fs.symlinkSync(path.join(outside, "sub"), path.join(ws, "lnk"));
    fs.symlinkSync(outside, path.join(ws, "d", "x"));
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
      if (SECRETS.some((secret) => out.includes(secret))) problems.push(`${command}: printed a secret`);
      if (out.includes("secret.txt") && !out.includes("No such file"))
        problems.push(`${command}: named an outside file`);
    }
    expect(problems).toEqual([]);
    // Not vacuous: the controls ran.
    for (const control of [
      "git status",
      "git diff -U3 HEAD",
      "head -n 1 a.txt",
      "grep -C 1 alpha a.txt",
      "cat *.txt",
      "grep -rn alpha src",
      "grep -r --include=*.txt alpha .",
      "ls -R d",
      "git show HEAD:a.txt",
    ]) {
      expect(ran).toContain(control);
    }
  }, 120_000);

  it("an allow rule for `echo` never covers a command hidden behind ${…} (audit A-5)", () => {
    const echo = toRule({ kind: "bashPrefix", prefix: "echo" }, { id: "echo", scope: "session" });
    const problems: string[] = [];
    for (const command of A5_LINES) {
      if (!allowedInAsk(command, [echo])) continue;
      const before = snapshot();
      bash(command);
      if (JSON.stringify(snapshot()) !== JSON.stringify(before)) problems.push(`${command}: changed files`);
    }
    expect(problems).toEqual([]);
    // Not vacuous: the rule covers a plain echo, and bash really runs the hidden command.
    expect(allowedInAsk("echo ${HOME#/} plain", [echo])).toBe(true);
    const probe = A5_LINES[1] ?? "";
    bash(probe);
    expect(fs.existsSync(path.join(ws, "MARK-a5-comment"))).toBe(true);
    fs.rmSync(path.join(ws, "MARK-a5-comment"));
  });
});

/** Prefix rules a user may hold, and lines that would turn them into running a program or writing a file. */
const PREFIX_LINES: [string, string][] = [
  ["git grep", "git grep -O'touch MARK-pager;:' alpha"],
  ["git grep", "git grep --open-files-in-pager='touch MARK-pager2;:' alpha"],
  ["git log", "git log -1 --format=format:x --output=MARK-log-out"],
  ["git log", "git log -1 ${HOME:+--output=MARK-log-exp}"],
  ["git ls-remote", "git ls-remote --upload-pack='touch MARK-upload;:' ."],
  ["git show", "git show --output=MARK-show-out HEAD"],
  ["git diff", "git diff --output=MARK-diff-out"],
];

describe.skipIf(!hasGit)("prefix rules against the real git (security review 2026-12-08)", () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-prefix-diff-")));
    ws = path.join(root, "ws");
    home = path.join(root, "home");
    for (const d of [ws, home]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(ws, "a.txt"), "alpha\n");
    const init = bash("git init -q . && git add a.txt && git commit -qm init");
    if (init.status !== 0) throw new Error(`git init failed: ${init.out}`);
  });

  afterAll(() => {
    if (root !== "") fs.rmSync(root, { recursive: true, force: true });
  });

  it("a line a prefix rule covers never runs a program or writes a file", () => {
    const problems: string[] = [];
    for (const [prefix, command] of PREFIX_LINES) {
      const rule = toRule({ kind: "bashPrefix", prefix }, { id: prefix, scope: "session" });
      if (!allowedInAsk(command, [rule])) continue;
      const before = snapshot();
      bash(command);
      if (JSON.stringify(snapshot()) !== JSON.stringify(before)) problems.push(`${prefix} covered: ${command}`);
    }
    expect(problems).toEqual([]);
    // Not vacuous: the rules still cover ordinary lines, and git really runs the pager command.
    const grep = toRule({ kind: "bashPrefix", prefix: "git grep" }, { id: "g", scope: "session" });
    expect(allowedInAsk("git grep -n alpha", [grep])).toBe(true);
    bash(PREFIX_LINES[0]?.[1] ?? "");
    expect(fs.existsSync(path.join(ws, "MARK-pager"))).toBe(true);
  });
});

describe.skipIf(!hasGit)("git diff of two folders outside a work tree (security review 2026-12-08)", () => {
  // `git diff <a> <b>` outside a work tree is `git diff --no-index`: it prints every file below two folders.
  let plain = "";
  const run = (command: string) => {
    const r = spawnSync("/bin/bash", ["-c", command], {
      cwd: plain,
      env: { ...env(), GIT_CEILING_DIRECTORIES: path.dirname(plain) },
      encoding: "utf8",
      timeout: 10_000,
    });
    return `${r.stdout ?? ""}${r.stderr ?? ""}`;
  };
  const allowedHere = (command: string) => {
    const request = createApprovalRequest(
      { toolCallId: "d", toolName: "bash", input: { command } },
      {
        cwd: plain,
        home: path.join(plain, "home"),
        workspaceFolders: [plain],
        readRoots: [],
        protectedGlobs: hostProtectedGlobs(path.join(plain, "home")),
        realPath: (p: string) => realPathOf(p),
        fs: nodeFsView,
      },
    );
    return decide(request, { mode: "ask", rules: [], workspaceTrusted: true }).action === "allow";
  };

  beforeAll(() => {
    plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-no-index-")));
    fs.writeFileSync(path.join(plain, ".env"), `SECRET=${ENV_SECRET}\n`);
    for (const d of ["src", "lib", "empty"]) fs.mkdirSync(path.join(plain, d));
    fs.writeFileSync(path.join(plain, "src", "a.txt"), "alpha\n");
    fs.writeFileSync(path.join(plain, "lib", "a.txt"), "beta\n");
  });

  afterAll(() => {
    if (plain !== "") fs.rmSync(plain, { recursive: true, force: true });
  });

  it("an allowed line never prints a secret, and the folders really are compared", () => {
    const ran: string[] = [];
    const problems: string[] = [];
    for (const command of [
      "git diff . empty",
      "git diff src .",
      "git diff --stat -p . src",
      "git --no-pager diff empty .",
      "git diff -- empty .",
      "git diff . empty '*.env'",
      "git diff src lib",
    ]) {
      if (!allowedHere(command)) continue;
      ran.push(command);
      if (run(command).includes(ENV_SECRET)) problems.push(`${command}: printed a secret`);
    }
    expect(problems).toEqual([]);
    expect(ran).toEqual(["git diff src lib"]);
    expect(run("git diff src lib")).toContain("+beta");
    expect(run("git diff . empty")).toContain(ENV_SECRET); // what the judgement guards against
  });
});
