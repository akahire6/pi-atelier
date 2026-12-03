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
