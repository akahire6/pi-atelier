// Regression tests for the 2026-12-03 security audit (findings A-1 …). Each block names the finding it pins.
// Pure decision-layer tests: the real-shell checks live in test/unit/*.test.ts and test/e2e/approval-security.test.ts.

import type { PermissionMode } from "@shared/protocol/common";
import { describe, expect, it } from "vitest";
import {
  type ApprovalPolicy,
  type ApprovalRule,
  createApprovalRequest,
  type Decision,
  decide,
  type RequestContext,
  type RuleMatcher,
  readOnlyBashPaths,
  splitBashCommand,
  suggestRules,
  toRule,
} from "./approval";

const ctx: RequestContext = { cwd: "/ws", home: "/home/u", workspaceFolders: ["/ws"] };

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
