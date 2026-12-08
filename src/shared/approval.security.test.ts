// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${…}" in shell command lines
// Regression tests for the 2026-12-03 security audit (findings A-1 …). Each block names the finding it pins.
// Pure decision-layer tests: the real-shell checks live in test/unit/*.test.ts and test/e2e/approval-security.test.ts.

import type { PermissionMode } from "@shared/protocol/common";
import { type FakeNode, fakeFs } from "@shared/testing/fakeFs";
import type { FsView } from "@shared/treeScan";
import { describe, expect, it } from "vitest";
import {
  type ApprovalPolicy,
  type ApprovalRule,
  bridgeAutoAllows,
  createApprovalRequest,
  type Decision,
  decide,
  listedResourceKeys,
  type RequestContext,
  type RuleMatcher,
  readOnlyBashPaths,
  splitBashCommand,
  suggestRules,
  toRule,
} from "./approval";

/** Nothing on disk: decisions that look at folders see none (tests for them build their own tree). */
const noFiles: FsView = { kind: () => undefined, list: () => undefined, readText: () => undefined };
const ctx: RequestContext = { cwd: "/ws", home: "/home/u", workspaceFolders: ["/ws"], fs: noFiles };

function judge(command: string, mode: PermissionMode = "ask", extra: Partial<ApprovalPolicy> = {}): Decision {
  const request = createApprovalRequest({ toolCallId: "c1", toolName: "bash", input: { command } }, ctx);
  return decide(request, { mode, rules: [], workspaceTrusted: true, ...extra });
}

const fmt = (d: Decision) => `${d.action}/${d.code}`;

let ruleCounter = 0;
function rule(match: RuleMatcher, effect: "allow" | "deny" = "allow"): ApprovalRule {
  return toRule(match, { id: `r${ruleCounter++}`, scope: "user", effect });
}

const ch = (code: number) => String.fromCharCode(code);

describe("A-1: whitespace that JavaScript's \\s accepts but bash does not", () => {
  // `ls<sep>#; touch marker`: bash sees the word `ls<sep>#`, then `touch marker`.
  const SEPARATORS: Record<string, string> = {
    CR: "\r",
    VT: "\v",
    FF: "\f",
    NBSP: ch(0xa0),
    LS_U2028: ch(0x2028),
    BOM_UFEFF: ch(0xfeff),
  };

  for (const [name, sep] of Object.entries(SEPARATORS)) {
    it(`ls<${name}>#; touch marker always asks, and rules see both commands`, () => {
      const command = `ls${sep}#; touch marker`;
      const analysis = splitBashCommand(command);
      expect(analysis.hiddenCharacters).toBe(true);
      expect(analysis.alwaysAsk).toBe(true);
      expect(analysis.segments).toEqual([`ls${sep}#`, "touch marker"]);
      expect(fmt(judge(command, "ask"))).toBe("ask/complexCommand");
      expect(fmt(judge(command, "acceptEdits"))).toBe("ask/complexCommand");
      expect(fmt(judge(command, "plan"))).toBe("deny/planMode");
      // An allow rule never covers such a line; a deny rule still sees the command after it.
      const npmTest = rule({ kind: "bashPrefix", prefix: "npm test" });
      expect(fmt(judge(`npm test${sep}#; touch marker`, "ask", { rules: [npmTest] }))).toBe("ask/complexCommand");
      const denyTouch = rule({ kind: "bashPrefix", prefix: "touch" }, "deny");
      expect(fmt(judge(command, "auto", { rules: [denyTouch] }))).toBe("deny/denyRule");
      // Nothing to offer as a standing rule.
      const request = createApprovalRequest({ toolCallId: "c1", toolName: "bash", input: { command } }, ctx);
      expect(suggestRules(request, { mode: "ask", workspaceTrusted: true })).toEqual([]);
    });
  }

  it("other invisible characters (zero-width space, bidi controls, NUL, ESC) also ask", () => {
    for (const code of [0x200b, 0x202e, 0x2066, 0x00, 0x1b, 0x85]) {
      const command = `ls${ch(code)} -la`;
      expect({ code, ...splitBashCommand(command) }).toMatchObject({ code, hiddenCharacters: true, alwaysAsk: true });
      expect({ code, d: fmt(judge(command)) }).toEqual({ code, d: "ask/complexCommand" });
    }
  });

  it("controls: real bash blanks behave as before", () => {
    expect(fmt(judge("ls #; touch marker"))).toBe("allow/readOnlyShell"); // a real comment in bash too
    expect(fmt(judge("ls\t#; touch marker"))).toBe("allow/readOnlyShell");
    expect(fmt(judge("ls\n#; touch marker"))).toBe("allow/readOnlyShell");
    expect(fmt(judge("ls; touch marker"))).toBe("ask/default");
    expect(fmt(judge("ls#; touch marker"))).toBe("ask/default"); // `#` inside a word is literal
    expect(fmt(judge("ls; touch marker", "plan"))).toBe("deny/planMode");
    const denyTouch = rule({ kind: "bashPrefix", prefix: "touch" }, "deny");
    expect(fmt(judge("ls; touch marker", "auto", { rules: [denyTouch] }))).toBe("deny/denyRule");
    expect(splitBashCommand("ls -la\n\tgit status").hiddenCharacters).toBe(false);
  });

  it("an unusual space inside quotes is text; outside quotes it asks", () => {
    const ideographic = ch(0x3000);
    expect(fmt(judge(`grep "a${ideographic}b" notes.txt`))).toBe("allow/readOnlyShell");
    expect(fmt(judge(`grep 'a${ch(0xa0)}b' notes.txt`))).toBe("allow/readOnlyShell");
    expect(fmt(judge(`ls${ideographic}-la`))).toBe("ask/complexCommand");
    expect(splitBashCommand(`cat${ch(0xa0)}notes.txt`).hiddenCharacters).toBe(true);
  });
});

describe("C-1: bidirectional controls that reorder what the approval card shows", () => {
  const [RLO, LRI, PDI, PDF] = [ch(0x202e), ch(0x2066), ch(0x2069), ch(0x202c)];
  const command = `X=${RLO}${LRI} touch c1-pwned.marker; Y=${PDI}${LRI} #ls -la${PDI}${PDF}`;

  it("asks with the closer-look code in every asking mode, and is refused in plan mode", () => {
    expect(splitBashCommand(command).hiddenCharacters).toBe(true);
    expect(fmt(judge(command, "ask"))).toBe("ask/complexCommand");
    expect(fmt(judge(command, "acceptEdits"))).toBe("ask/complexCommand");
    expect(fmt(judge(command, "plan"))).toBe("deny/planMode");
  });
});

// A backslash, kept out of the source text so that no tool turns `-` into the character itself.
const BS = String.fromCharCode(92);
const OUT = "../outside/dummy_secret.txt";

/** git's -U / --unified take their value attached only; the allow-list read the next word as the value. */
const A2_ATTACKS = [
  "git diff --no-index -U .env a.txt",
  `git diff --no-index -U ${OUT} a.txt`,
  "git diff --no-index -U --output=marker-a2 a.txt b.txt",
  "git diff --no-index --unified --output=marker-a2 a.txt b.txt",
  "git diff --no-index -U --output=/outside/written-by-git.sh -U '--line-prefix=touch marker-from-sh;#' a.txt b.txt",
  `git diff --no-index -U --output=.git/config -U $'--line-prefix=${BS}n[core]${BS}n${BS}tfsmonitor = "touch m; false"${BS}n#' a.txt b.txt`,
  "git log -U --output=marker-log",
  "git show -U --output=marker-show",
  "git diff -U --output=marker-diff",
];

/** BSD tools stop at the first operand, BSD grep's --context value is optional, bash 3.2 keeps `$'\u…'`. */
const A4_ATTACKS = [
  `head a.txt -n ${OUT}`,
  `tail a.txt -n ${OUT}`,
  `head -n 1 a.txt -c ${OUT}`,
  `cut -c 1- a.txt -d ${OUT}`,
  `grep --context ${OUT} -e dummy`,
  "grep --context .env -e SECRET",
  `head $'${BS}u002dn' ${OUT} a.txt`,
  `stat a.txt -f ${OUT}`,
  "du a.txt -d ../outside",
];

/** `--format` takes `--sort` as its value, so `pwned` is a branch name: git creates it. */
const A9_ATTACKS = ["git branch --format --sort pwned"];

describe("A-2, A-4, A-9: option values the tools read differently", () => {
  for (const command of [...A2_ATTACKS, ...A4_ATTACKS, ...A9_ATTACKS]) {
    it(`${command} is not a read-only line`, () => {
      expect(readOnlyBashPaths(command)).toBeUndefined();
      for (const mode of ["ask", "acceptEdits", "plan"] as const) {
        expect({ mode, action: judge(command, mode).action }).not.toEqual({ mode, action: "allow" });
      }
      expect(fmt(judge(command, "plan"))).toBe("deny/planMode");
    });
  }

  it("controls: the same tools used the ordinary way stay read-only", () => {
    for (const command of [
      "git status",
      "git diff -U3 HEAD",
      "git diff --unified=5",
      "git diff -U",
      "git log --unified=5 -n 3",
      "git log -n 3 --format=%H",
      "git log --author 'Jane Doe' -n 2 --oneline",
      "git log --since 2.weeks --stat",
      "git show HEAD --stat",
      "git diff --stat a.txt",
      "git branch",
      "git branch -a",
      "git branch --list",
      "git branch --list 'feat/*'",
      "git branch --sort=-committerdate '--format=%(refname:short)'",
      "git branch --sort committerdate",
      "head -n 5 a.txt",
      "head -5 a.txt",
      "head -c 100 a.txt",
      "tail -n +2 a.txt",
      "tail -n -3 a.txt",
      "grep -C 2 foo a.txt",
      "grep --context=2 -e foo a.txt",
      "grep -rn -A 3 TODO src",
      "grep -m 1 foo a.txt",
      "cut -d , -f 1 a.csv",
      "cut -c 1-10 a.txt",
      "du -d 1 .",
      "du -sh src",
      "stat -f %z a.txt",
      "ls src -la",
      "diff -u a.txt b.txt",
    ]) {
      expect({ command, d: fmt(judge(command)) }).toEqual({ command, d: "allow/readOnlyShell" });
    }
  });

  it("the value of an option is judged as a path too, so a secret or outside path never hides there", () => {
    expect(fmt(judge("git log --grep .env"))).toBe("ask/protectedPath");
    expect(fmt(judge(`git log --author ${OUT}`))).toBe("ask/outsideWorkspace");
    expect(fmt(judge("grep -e /etc/passwd a.txt"))).toBe("ask/outsideWorkspace");
  });

  it("refuses option-looking values, non-numeric counts and options after an operand", () => {
    for (const command of [
      `head -n ${OUT} a.txt`, // BSD: illegal line count; still never a "value"
      "head -n x a.txt",
      "grep -A x foo a.txt",
      "git log -n --output=x",
      "git log --author --output=x",
      "grep -e --file=x a.txt",
      "head a.txt -n 5",
      "grep foo a.txt -r",
      "cut -f 1 a.txt -d ,",
      "git diff --no-index a.txt b.txt",
      "diff --no-index a.txt b.txt",
      "git -C . constructor",
      "git constructor",
      "git __proto__",
      "git toString",
      `cat $'a${BS}u002eenv'`,
      `cat $'${BS}U0000002e'env`,
      "git branch pwned",
      "git branch --format x pwned",
    ]) {
      expect({ command, action: judge(command).action }).toEqual({ command, action: "ask" });
    }
  });
});

function judgeWrite(path: string, mode: PermissionMode): Decision {
  const request = createApprovalRequest({ toolCallId: "w1", toolName: "write", input: { path, content: "x" } }, ctx);
  return decide(request, { mode, rules: [], workspaceTrusted: true });
}

function prefixesOffered(command: string): string[] {
  const request = createApprovalRequest({ toolCallId: "s1", toolName: "bash", input: { command } }, ctx);
  return suggestRules(request, { mode: "ask", workspaceTrusted: true }).flatMap((s) =>
    s.match.kind === "bashPrefix" ? [s.match.prefix] : [],
  );
}

describe("A-3: git -C <dir> with a fake bare repository", () => {
  it("git -C <another folder> is not read-only; -C naming the working directory itself is", () => {
    for (const command of [
      "git -C x status",
      "git -C x diff",
      "git -C x log",
      "git -C x/ status --short",
      "git -C /ws/x status",
      "git -C .. status",
      "git -C /ws -C x status",
    ]) {
      expect({ command, d: fmt(judge(command, "ask")) }).toEqual({ command, d: "ask/default" });
      expect({ command, d: fmt(judge(command, "plan")) }).toEqual({ command, d: "deny/planMode" });
    }
    for (const command of ["git -C /ws status", "git -C . log -n 3", "git -C /ws/ diff --stat"]) {
      expect({ command, d: fmt(judge(command, "ask")) }).toEqual({ command, d: "allow/readOnlyShell" });
    }
  });

  it("writing the files git reads for attributes, submodules and hooks asks, even in Auto-edit", () => {
    for (const path of [
      ".gitattributes",
      "sub/.gitattributes",
      ".gitmodules",
      ".husky/pre-commit",
      ".githooks/pre-push",
    ]) {
      expect({ path, d: fmt(judgeWrite(path, "acceptEdits")) }).toEqual({ path, d: "ask/protectedPath" });
    }
    expect(fmt(judgeWrite("src/a.ts", "acceptEdits"))).toBe("allow/acceptEdits");
    // Reading them is not a secret.
    const read = createApprovalRequest({ toolCallId: "r1", toolName: "read", input: { path: ".gitattributes" } }, ctx);
    expect(fmt(decide(read, { mode: "ask", rules: [], workspaceTrusted: true }))).toBe("allow/readOnly");
  });
});

describe("A-12: prefix rules that let any arguments run code", () => {
  it("are not offered; an exact rule still is", () => {
    for (const command of [
      "git config user.name x",
      "git submodule update --init",
      "git apply x.patch",
      "git am x.mbox",
      "git fetch origin",
      "git pull",
      "git clone https://example.com/r.git",
      "npm install left-pad",
      "npm i left-pad",
      "npm ci",
      "pnpm add x",
      "yarn add x",
      "bun install",
      "make test",
      "just build",
      "docker compose up",
      "docker build .",
    ]) {
      expect({ command, prefixes: prefixesOffered(command) }).toEqual({ command, prefixes: [] });
      const request = createApprovalRequest({ toolCallId: "s1", toolName: "bash", input: { command } }, ctx);
      const offered = suggestRules(request, { mode: "ask", workspaceTrusted: true });
      expect(offered.some((rule) => rule.match.kind === "bashExact")).toBe(true);
    }
    expect(prefixesOffered("npm test")).toEqual(["npm test"]);
    expect(prefixesOffered("git commit -m x")).toEqual(["git commit"]);
  });
});

describe("A-5: quotes and comments inside ${…}", () => {
  // Bash reads `${…}` as one unit: quotes inside it nest, and `;`, newlines, blanks and `#` are text. A lexer that
  // does not track it ends the double quote too early or takes `#` for a comment, and hides the next command.
  const NESTED = `"\${x:-'"'}"\ntouch marker\n#'`;
  const COMMENT = "${x:-a #b}; touch marker";
  const npmTest = () => rule({ kind: "bashPrefix", prefix: "npm test" });
  const echoRule = () => rule({ kind: "bashPrefix", prefix: "echo" });
  const denyTouch = () => rule({ kind: "bashPrefix", prefix: "touch" }, "deny");

  it("a quote nested in ${…} inside double quotes never lets an allow rule cover the line", () => {
    const line = `npm test ${NESTED}`;
    expect(splitBashCommand(line).alwaysAsk).toBe(true);
    expect(fmt(judge(line, "ask", { rules: [npmTest()] }))).toBe("ask/complexCommand");
    expect(fmt(judge(line, "acceptEdits", { rules: [npmTest()] }))).toBe("ask/complexCommand");
    expect(fmt(judge(line, "plan", { rules: [npmTest()] }))).toBe("deny/planMode");
    expect(fmt(judge(`echo ${NESTED}`, "ask", { rules: [echoRule()] }))).toBe("ask/complexCommand");
    // A deny rule cannot see past it either, so auto mode asks instead of running it.
    expect(fmt(judge(line, "auto", { rules: [denyTouch()] }))).toBe("ask/complexCommand");
  });

  it("`#` inside an unquoted ${…} is text, not a comment: the command after it is seen", () => {
    const line = `echo ${COMMENT}`;
    expect(splitBashCommand(line).segments).toEqual(["echo ${x:-a #b}", "touch marker"]);
    expect(fmt(judge(line, "ask", { rules: [echoRule()] }))).toBe("ask/default");
    expect(fmt(judge(line, "auto", { rules: [denyTouch()] }))).toBe("deny/denyRule");
    expect(fmt(judge(`npm test ${COMMENT}`, "ask", { rules: [npmTest()] }))).toBe("ask/default");
  });

  it("separators, nested braces and substitutions inside ${…} always ask", () => {
    for (const line of [
      "echo ${x:-a;touch marker}",
      "echo ${x:-a\ntouch marker}",
      "echo ${x:-a|b}",
      "echo ${x:-{a}}",
      "echo ${x:-`echo }`}; touch marker",
      'echo "${x:-$(echo "}")}"',
      "echo ${x:-'}'}",
      'echo "${x:-\\}}"',
      "echo ${x",
      "echo $[1 #]; touch marker",
    ]) {
      expect({ line, alwaysAsk: splitBashCommand(line).alwaysAsk }).toEqual({ line, alwaysAsk: true });
      expect({ line, d: fmt(judge(line, "ask", { rules: [echoRule()] })) }).toEqual({ line, d: "ask/complexCommand" });
    }
  });

  it("controls: plain expansions still split, match rules and read the way they did", () => {
    const rules = [npmTest()];
    expect(fmt(judge("npm test\ntouch marker", "ask", { rules }))).toBe("ask/default");
    expect(fmt(judge('npm test "x"\ntouch marker', "ask", { rules }))).toBe("ask/default");
    expect(fmt(judge('npm test "${x:-a}"\ntouch marker', "ask", { rules }))).toBe("ask/default");
    expect(fmt(judge(`npm test '"'\ntouch marker`, "ask", { rules }))).toBe("ask/default");
    const echo = [echoRule()];
    expect(fmt(judge('echo "${x:-a}"', "ask", { rules: echo }))).toBe("allow/allowRule");
    expect(fmt(judge("echo ${#x} ${x#*/} ${x%.*} ${x:-a b}", "ask", { rules: echo }))).toBe("allow/allowRule");
    // A prefix rule for a CLI with dangerous options never covers an expansion: it could become one of them.
    expect(fmt(judge('npm test "${x:-a}"', "ask", { rules }))).toBe("ask/default");
    expect(fmt(judge("npm test; touch m", "auto", { rules: [denyTouch()] }))).toBe("deny/denyRule");
    expect(splitBashCommand('echo "${HOME}/x" ${PWD}').alwaysAsk).toBe(false);
    // Read-only judgement never trusts an expansion.
    expect(fmt(judge("cat ${HOME}/notes.txt"))).toBe("ask/default");
  });
});

// A-6 and A-7 look at the disk: a workspace with links that lead out of it and with secret files in it.
const CURLY = String.fromCharCode(0x2019);
function diskCtx(extra: Record<string, FakeNode> = {}): RequestContext {
  const disk = fakeFs({
    "/ws/.git/HEAD": "ref: refs/heads/main",
    "/ws/a.txt": "alpha",
    "/ws/d/a.txt": "alpha",
    "/ws/e": null,
    "/ws/src/a.ts": "export {}",
    "/ws/keylink": { link: "/out/secret.txt" },
    "/ws/lnk": { link: "/out/sub" },
    "/ws/d/x": { link: "/out" },
    [`/ws/docs${CURLY}`]: { link: "/out" },
    "/ws/.env": "SECRET=dummy",
    "/ws/key.pem": "-----BEGIN dummy",
    "/ws/id_rsa": "dummy",
    "/ws/credentials.json": "{}",
    "/out/secret.txt": "outside",
    "/out/x": "outside",
    "/out/sub": null,
    ...extra,
  });
  return { cwd: "/ws", home: "/home/u", workspaceFolders: ["/ws"], realPath: disk.realPath, fs: disk };
}

function judgeOn(
  context: RequestContext,
  toolName: string,
  input: unknown,
  mode: PermissionMode = "ask",
  extra: Partial<ApprovalPolicy> = {},
): string {
  const request = createApprovalRequest({ toolCallId: "c", toolName, input }, context);
  return fmt(decide(request, { mode, rules: [], workspaceTrusted: true, ...extra }));
}
const shellOn = (context: RequestContext, command: string, mode: PermissionMode = "ask") =>
  judgeOn(context, "bash", { command }, mode);

describe("A-6: links out of the workspace behind globs, `..`, recursion and read's name variants", () => {
  it("a glob is expanded and every match judged by where it really leads", () => {
    const c = diskCtx();
    expect(shellOn(c, "cat keyl*")).toBe("ask/outsideWorkspace");
    expect(shellOn(c, "cat keyl*", "plan")).toBe("ask/outsideWorkspace");
    expect(shellOn(c, "cat key*")).toBe("ask/protectedPath"); // key.pem as well
    expect(shellOn(c, "ls d/*")).toBe("ask/outsideWorkspace"); // ls lists what the link d/x points at
    expect(shellOn(c, "cat *.txt")).toBe("allow/readOnlyShell");
    expect(shellOn(c, "wc -l src/*.ts")).toBe("allow/readOnlyShell");
    expect(shellOn(c, "cat *.nothing")).toBe("allow/readOnlyShell"); // no match: the word stays as written
    // Without a view of the disk a glob cannot be judged.
    expect(judgeOn({ ...c, fs: undefined }, "bash", { command: "cat *.txt" })).toBe("ask/default");
  });

  it("`..` after a link is where the kernel takes it: next to the link's target", () => {
    const c = diskCtx();
    expect(shellOn(c, "cat lnk/../x")).toBe("ask/outsideWorkspace");
    expect(shellOn(c, "cat lnk/../x", "plan")).toBe("ask/outsideWorkspace");
    expect(shellOn(c, "cat d/../a.txt")).toBe("allow/readOnlyShell");
  });

  it("recursion that follows links, and folder operands of diff, are not read-only", () => {
    const c = diskCtx();
    expect(shellOn(c, "diff -rN d e")).toBe("ask/default");
    expect(shellOn(c, "diff -r d e", "plan")).toBe("deny/planMode");
    expect(shellOn(c, "diff d e")).toBe("ask/default");
    expect(shellOn(c, "ls -LR d")).toBe("ask/default");
    expect(shellOn(c, "ls -R -L d")).toBe("ask/default");
    expect(shellOn(c, "ls --recursive --dereference d")).toBe("ask/default");
    expect(shellOn(c, "git -C d diff --no-index x/secret.txt a.txt")).toBe("ask/default");
    // Controls.
    expect(shellOn(c, "diff -u a.txt d/a.txt")).toBe("allow/readOnlyShell");
    expect(shellOn(c, "ls -R d")).toBe("allow/readOnlyShell");
    expect(shellOn(c, "ls -la d")).toBe("allow/readOnlyShell");
    expect(shellOn(c, "cat keylink")).toBe("ask/outsideWorkspace");
    expect(shellOn(c, "ls -LR src")).toBe("ask/default"); // the combination itself, wherever it points
  });

  it("read: the name Pi opens when the written one does not exist is the one judged", () => {
    const c = diskCtx();
    expect(judgeOn(c, "read", { path: "docs'/secret.txt" })).toBe("ask/linkedPath");
    expect(judgeOn(c, "read", { path: "docs'/secret.txt" }, "plan")).toBe("ask/linkedPath");
    expect(bridgeAutoAllows("readOnly", "read", true, { path: "docs'/secret.txt" }, c)).toBe(false);
    // Without a view of the disk, the riskiest variant decides.
    const blind: RequestContext = { ...c, fs: undefined };
    expect(bridgeAutoAllows("readOnly", "read", true, { path: "docs'/secret.txt" }, blind)).toBe(false);
    // Controls: an existing name is opened as written; other tools do not try variants.
    expect(judgeOn(c, "read", { path: "a.txt" })).toBe("allow/readOnly");
    expect(bridgeAutoAllows("readOnly", "read", true, { path: "a.txt" }, c)).toBe(true);
    expect(judgeOn(diskCtx({ "/ws/docs'/secret.txt": "inside" }), "read", { path: "docs'/secret.txt" })).toBe(
      "allow/readOnly",
    );
  });
});

describe("A-7: recursive searches, globs, git objects and the grep tool reach secret files", () => {
  it("shell searches that read a secret below their folder ask", () => {
    const c = diskCtx();
    for (const command of [
      "grep -r SECRET .",
      "grep -rn SECRET",
      "git grep --no-index dummy",
      "git grep dummy",
      "git grep dummy -- 'k*'",
      "rg --hidden --no-ignore dummy",
      "rg dummy", // key.pem, id_rsa and credentials.json are neither hidden nor ignored here
      "rg -uu dummy",
    ]) {
      expect({ command, d: shellOn(c, command) }).toEqual({ command, d: "ask/protectedPath" });
      expect({ command, d: shellOn(c, command, "plan") }).toEqual({ command, d: "ask/protectedPath" });
    }
  });

  it("globs and git objects that name a secret ask; new secret names ask too", () => {
    const c = diskCtx();
    for (const command of [
      "cat *.pe[m]",
      "cat *",
      "head id_rs?",
      "git show HEAD:.env",
      "git show :.env",
      "git show :0:.env",
      "git diff HEAD:key.pem HEAD:a.txt",
      "cat credentials.json",
    ]) {
      expect({ command, d: shellOn(c, command) }).toEqual({ command, d: "ask/protectedPath" });
    }
    for (const name of [
      "credentials.json",
      "sa-key.json",
      "my-service-account.json",
      "terraform.tfstate",
      "prod.tfvars",
      ".pgpass",
      ".my.cnf",
      "putty.ppk",
      "release.jks",
      "app.keystore",
      "vault.kdbx",
      ".bash_history",
      ".zsh_history",
      ".boto",
      ".s3cfg",
      ".codex/auth.json",
      ".config/github-copilot/apps.json",
      ".gemini/oauth_creds.json",
      ".config/op/config",
    ]) {
      expect({ name, d: judgeOn(c, "read", { path: name }, "plan") }).toEqual({ name, d: "ask/protectedPath" });
    }
  });

  it("the grep tool on a folder asks when a secret is in reach (its glob included)", () => {
    const c = diskCtx();
    const grep = (input: Record<string, unknown>) => judgeOn(c, "grep", { pattern: "x", ...input });
    expect(grep({ path: ".", glob: "*.pem" })).toBe("ask/protectedPath");
    expect(bridgeAutoAllows("readOnly", "grep", true, { pattern: "x", path: ".", glob: "*.pem" }, c)).toBe(false);
    expect(grep({})).toBe("ask/protectedPath");
    // Controls: a folder without secrets, a file, and a glob that matches none.
    expect(grep({ path: "src" })).toBe("allow/readOnly");
    expect(bridgeAutoAllows("readOnly", "grep", true, { pattern: "x", path: "src" }, c)).toBe(true);
    expect(grep({ path: "a.txt" })).toBe("allow/readOnly");
    expect(grep({ path: ".", glob: "*.ts" })).toBe("allow/readOnly");
  });

  it("ripgrep's ignore files are followed: ignored secrets are out of reach, unless a glob names them", () => {
    const ignored = diskCtx({ "/ws/.gitignore": "*.pem\nid_rsa\ncredentials.json\n.env\n" });
    expect(shellOn(ignored, "rg dummy")).toBe("allow/readOnlyShell");
    expect(judgeOn(ignored, "grep", { pattern: "x" })).toBe("allow/readOnly");
    expect(judgeOn(ignored, "grep", { pattern: "x", glob: "*.pem" })).toBe("ask/protectedPath");
    expect(shellOn(ignored, "rg -g '*.pem' dummy")).toBe("ask/protectedPath");
    expect(shellOn(ignored, "rg --no-ignore dummy")).toBe("ask/protectedPath");
    // grep -r does not read ignore files.
    expect(shellOn(ignored, "grep -r dummy .")).toBe("ask/protectedPath");
  });

  it("controls: searches that stay away from secrets still run without asking", () => {
    const c = diskCtx();
    for (const command of [
      "grep SECRET a.txt",
      "grep -rn foo src",
      "grep -r --include=*.ts foo .",
      "grep -r --exclude=.env --exclude=*.pem --exclude=id_rsa --exclude=credentials.json foo .",
      "rg foo src",
      "rg --files",
      "git show HEAD:a.txt",
      "git log -n 3 --oneline",
    ]) {
      expect({ command, d: shellOn(c, command) }).toEqual({ command, d: "allow/readOnlyShell" });
    }
  });

  it("a search that cannot be checked (no view of the disk) asks", () => {
    const blind: RequestContext = { ...diskCtx(), fs: undefined };
    expect(judgeOn(blind, "bash", { command: "grep -rn foo src" })).toBe("ask/protectedPath");
    expect(judgeOn(blind, "grep", { pattern: "x", path: "src" })).toBe("ask/protectedPath");
  });
});

describe("B-1: Windows network and device paths are never touched before approval", () => {
  const CWD = "C:/work/app";
  const INPUTS = [
    "\\\\attacker.example\\share\\x.txt",
    "//attacker.example/share/x.txt",
    "file://attacker.example/share/x.txt",
    "\\\\?\\UNC\\attacker.example\\share\\x.txt",
    "\\\\attacker.example@SSL@443\\DavWWWRoot\\x.txt",
    "\\\\.\\pipe\\x",
  ];

  /** A context that records every disk access the policy makes. */
  function recording(cwd = CWD, folders = [cwd]): { ctx: RequestContext; touched: string[] } {
    const touched: string[] = [];
    const disk: FsView = {
      kind: (p) => {
        touched.push(`kind:${p}`);
        return undefined;
      },
      list: (p) => {
        touched.push(`list:${p}`);
        return undefined;
      },
      readText: (p) => {
        touched.push(`readText:${p}`);
        return undefined;
      },
    };
    const realPath = (p: string) => {
      touched.push(`realPath:${p}`);
      return p;
    };
    return { ctx: { cwd, home: "C:/Users/dev", workspaceFolders: folders, realPath, fs: disk }, touched };
  }
  const network = (touched: string[]) => touched.filter((t) => /:(\/\/|\\\\)/.test(t));

  it("file tools on a network path: no disk access, refused in every mode", () => {
    for (const raw of INPUTS) {
      for (const [toolName, input] of [
        ["write", { path: raw, content: "x" }],
        ["edit", { path: raw, edits: [] }],
        ["read", { path: raw }],
        ["ls", { path: raw }],
        ["grep", { pattern: "x", path: raw }],
        ["find", { pattern: "*", path: raw }],
      ] as const) {
        const { ctx: c, touched } = recording();
        const request = createApprovalRequest({ toolCallId: "t", toolName, input }, c);
        expect({ raw, toolName, touched: network(touched) }).toEqual({ raw, toolName, touched: [] });
        for (const mode of ["ask", "acceptEdits", "plan", "auto"] as const) {
          const d = decide(request, { mode, rules: [], workspaceTrusted: true });
          expect({ raw, toolName, mode, d: fmt(d) }).toEqual({ raw, toolName, mode, d: "deny/networkPath" });
        }
        expect(bridgeAutoAllows("readOnly", toolName, true, input, c)).toBe(false);
      }
    }
  });

  it("shell lines that name a network path ask, without touching it", () => {
    const { ctx: c, touched } = recording();
    for (const command of [
      "cat //attacker.example/share/x.txt",
      "ls //attacker.example/share/*",
      "cat a/../../..//attacker/s/x",
      "cd //attacker.example/share && ls",
      "git -C //attacker.example/share status",
      "grep -r x //attacker.example/share",
    ]) {
      const request = createApprovalRequest({ toolCallId: "t", toolName: "bash", input: { command } }, c);
      expect(fmt(decide(request, { mode: "ask", rules: [], workspaceTrusted: true }))).toMatch(/^ask\//);
    }
    expect(network(touched)).toEqual([]);
  });

  it("control: a workspace on a network share works as before inside it", () => {
    // VS Code gives a share's folder in Windows form.
    const share = `${BS}${BS}server${BS}share${BS}proj`;
    const { ctx: c, touched } = recording(share, [share]);
    const request = createApprovalRequest(
      { toolCallId: "t", toolName: "write", input: { path: "src/a.ts", content: "x" } },
      c,
    );
    expect(touched).toContain("realPath://server/share/proj/src/a.ts");
    expect(fmt(decide(request, { mode: "acceptEdits", rules: [], workspaceTrusted: true }))).toBe("allow/acceptEdits");
    // Another share, or a device path, is still refused.
    const other = createApprovalRequest(
      { toolCallId: "t", toolName: "read", input: { path: "//attacker.example/share/x.txt" } },
      c,
    );
    expect(fmt(decide(other, { mode: "ask", rules: [], workspaceTrusted: true }))).toBe("deny/networkPath");
    expect(network(touched).some((t) => t.includes("attacker"))).toBe(false);
  });
});

describe("A-11: a line with very many operands is judged quickly", () => {
  it("is not read-only past the operand limit, and resolves each distinct path once", () => {
    let calls = 0;
    const disk = fakeFs({ "/ws/a": "x" });
    const c: RequestContext = {
      cwd: "/ws",
      home: "/home/u",
      workspaceFolders: ["/ws"],
      fs: disk,
      realPath: (p) => {
        calls += 1;
        return disk.realPath(p);
      },
    };
    const judgeLine = (command: string) =>
      fmt(
        decide(createApprovalRequest({ toolCallId: "t", toolName: "bash", input: { command } }, c), {
          mode: "ask",
          rules: [],
          workspaceTrusted: true,
        }),
      );
    const t0 = performance.now();
    expect(judgeLine(`cat${" a".repeat(100_000)}`)).toBe("ask/default");
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(calls).toBeLessThanOrEqual(1); // the working directory itself
    // Below the limit: allowed, and `a` is resolved once however often it is named.
    calls = 0;
    expect(judgeLine(`cat${" a".repeat(200)}`)).toBe("allow/readOnlyShell");
    expect(calls).toBeLessThan(10);
  });
});

describe("A-8: deny rules in auto mode see through case, interpreters, wrappers and git -c", () => {
  const denyTouch = () => rule({ kind: "bashPrefix", prefix: "touch" }, "deny");

  it("never runs what a deny rule names, unasked", () => {
    const NBSP = String.fromCharCode(0xa0);
    for (const command of [
      "TOUCH m",
      "/usr/bin/TOUCH m",
      "Touch m",
      "caffeinate -i touch m",
      "script -q /dev/null touch m",
      `awk 'BEGIN{system("touch m")}'`,
      `perl -e 'system("touch","m")'`,
      `python3 -c 'import os; os.system("touch m")'`,
      `node -e 'require("child_process").execSync("touch m")'`,
      "git -c alias.x='!touch m' x",
      `ls${NBSP}#; touch m`,
      "echo ${x:-a #b}; touch m",
    ]) {
      const d = fmt(judge(command, "auto", { rules: [denyTouch()] }));
      expect({ command, allowed: d.startsWith("allow/") }).toEqual({ command, allowed: false });
    }
  });

  it("controls: ordinary lines still run in auto mode, and a named command is still refused", () => {
    expect(fmt(judge("ls -la", "auto", { rules: [denyTouch()] }))).toBe("allow/autoMode");
    expect(fmt(judge("git status", "auto", { rules: [denyTouch()] }))).toBe("allow/autoMode");
    expect(fmt(judge("touch m", "auto", { rules: [denyTouch()] }))).toBe("deny/denyRule");
    // Without deny rules, auto mode is Pi's native behavior.
    expect(fmt(judge("awk 'BEGIN{print 1}'", "auto"))).toBe("allow/autoMode");
  });
});

describe("A-10: read_mcp_resource sends a URI to an MCP server", () => {
  const LISTED = JSON.stringify({ resources: [{ server: "files", uri: "file:///ws/README.md", name: "readme" }] });
  const listed = new Set(listedResourceKeys({ content: [{ type: "text", text: LISTED }] }));
  const at = (uri: string, extra: Partial<RequestContext> = {}) =>
    createApprovalRequest(
      { toolCallId: "r", toolName: "read_mcp_resource", input: { server: "files", uri } },
      { ...ctx, listedMcpResources: listed, ...extra },
    );
  const decideIn = (request: ReturnType<typeof at>, mode: PermissionMode, trusted = true, rules: ApprovalRule[] = []) =>
    fmt(decide(request, { mode, rules, workspaceTrusted: trusted }));

  it("a URI the server did not list asks, in every asking mode; the bridge never runs it alone", () => {
    const request = at("file:///etc/passwd");
    expect(decideIn(request, "ask")).toBe("ask/default");
    expect(decideIn(request, "acceptEdits")).toBe("ask/default");
    expect(decideIn(request, "plan")).toBe("ask/default");
    expect(decideIn(request, "ask", false)).toBe("ask/untrustedWorkspace");
    expect(
      bridgeAutoAllows("readOnly", "read_mcp_resource", true, { server: "files", uri: "file:///etc/passwd" }, ctx),
    ).toBe(false);
  });

  it("controls: a listed URI reads on its own outside plan mode; auto mode and server rules as before", () => {
    const request = at("file:///ws/README.md");
    expect(decideIn(request, "ask")).toBe("allow/readOnly");
    expect(decideIn(request, "plan")).toBe("ask/default");
    expect(decideIn(at("file:///etc/passwd"), "auto")).toBe("allow/autoMode");
    const serverRule = rule({ kind: "mcpServer", server: "files" });
    expect(decideIn(at("file:///etc/hosts"), "ask", true, [serverRule])).toBe("allow/allowRule");
    expect(listedResourceKeys({ content: [{ type: "text", text: "{truncated" }] })).toEqual([]);
  });
});

describe("C-5: a rule for a web page does not cover its subdomains or other folders", () => {
  const fetchOf = (url: string) =>
    createApprovalRequest({ toolCallId: "w", toolName: "web_fetch", input: { url } }, ctx);
  const [offered] = suggestRules(fetchOf("https://docs.example.com/guide/install?x=1"), {
    mode: "ask",
    workspaceTrusted: true,
  });
  const accepted = toRule(offered?.match ?? { kind: "tool", toolName: "x" }, { id: "w", scope: "session" });
  const decideUrl = (url: string, rules: ApprovalRule[]) =>
    fmt(decide(fetchOf(url), { mode: "ask", rules, workspaceTrusted: true }));

  it("the offered rule covers the page's folder on that host only", () => {
    expect(offered?.match).toEqual({
      kind: "webDomain",
      domain: "docs.example.com",
      exactHost: true,
      pathPrefix: "/guide/",
    });
    expect(decideUrl("https://docs.example.com/guide/other", [accepted])).toBe("allow/allowRule");
    expect(decideUrl("https://x9f3.docs.example.com/guide/?leak=SECRET", [accepted])).toBe("ask/urlUnseen");
    expect(decideUrl("https://docs.example.com/other/?leak=SECRET", [accepted])).toBe("ask/urlUnseen");
  });

  it("control: a stored host rule keeps covering the host and its subdomains", () => {
    const host = rule({ kind: "webDomain", domain: "docs.example.com" });
    expect(decideUrl("https://x9f3.docs.example.com/anything", [host])).toBe("allow/allowRule");
  });
});
