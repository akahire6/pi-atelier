// Regression tests for the 2026-12-08 security review of the approval gate. Each block names the weakness it pins.
// Pure decision-layer tests on an in-memory disk: the real-tool checks live in test/unit/*.test.ts.

import type { PermissionMode } from "@shared/protocol/common";
import { type FakeNode, fakeFs } from "@shared/testing/fakeFs";
import { describe, expect, it } from "vitest";
import {
  type ApprovalRule,
  bridgeAutoAllows,
  createApprovalRequest,
  type Decision,
  decide,
  type RequestContext,
} from "./approval";

const fmt = (d: Decision) => `${d.action}/${d.code}`;

/** A context like the host's, on an in-memory disk. */
function onDisk(nodes: Record<string, FakeNode>, extra: Partial<RequestContext> = {}): RequestContext {
  const fs = fakeFs(nodes);
  return { cwd: "/ws", home: "/home/u", workspaceFolders: ["/ws"], fs, realPath: fs.realPath, ...extra };
}

function judgeIn(
  ctx: RequestContext,
  toolName: string,
  input: unknown,
  mode: PermissionMode = "ask",
  rules: ApprovalRule[] = [],
): string {
  const request = createApprovalRequest({ toolCallId: "t1", toolName, input }, ctx);
  return fmt(decide(request, { mode, rules, workspaceTrusted: true }));
}

const bash = (ctx: RequestContext, command: string, mode: PermissionMode = "ask") =>
  judgeIn(ctx, "bash", { command }, mode);

describe("credential files the secret globs missed", () => {
  const ctx = onDisk({
    "/ws/.git/config": "[core]\n\tbare = false\n",
    "/ws/.dev.vars": "K=1",
    "/ws/AuthKey_ABC123.p8": "k",
    "/ws/auth.json": "{}",
    "/ws/secrets.json": "{}",
    "/ws/config/secrets.yml": "k: 1",
    "/ws/config/secrets.yaml": "k: 1",
    "/ws/secrets.toml": "k = 1",
    "/ws/.env-production": "K=1",
    "/ws/README.md": "# r",
  });

  it("reading one asks, with the shell and with the read tool", () => {
    for (const path of [
      ".git/config",
      ".dev.vars",
      ".dev.vars.staging",
      "AuthKey_ABC123.p8",
      "auth.json",
      "secrets.json",
      "config/secrets.yml",
      "config/secrets.yaml",
      "secrets.toml",
      ".env-production",
    ]) {
      expect({ path, d: bash(ctx, `cat ${path}`) }).toEqual({ path, d: "ask/protectedPath" });
      expect({ path, d: judgeIn(ctx, "read", { path }) }).toEqual({ path, d: "ask/protectedPath" });
      expect({ path, bridge: bridgeAutoAllows("readOnly", "read", true, { path }, ctx) }).toEqual({
        path,
        bridge: false,
      });
    }
  });

  it("controls: ordinary files still read without asking", () => {
    expect(bash(ctx, "cat README.md")).toBe("allow/readOnlyShell");
    expect(judgeIn(ctx, "read", { path: "README.md" })).toBe("allow/readOnly");
  });
});

describe("a recursive search that enters .git reads its config", () => {
  const TOKEN_CONFIG = "[remote]\n\turl = https://x-access-token:T@example.com/a/b\n";
  const repo = (config: string) =>
    onDisk({ "/ws/.git/HEAD": "ref", "/ws/.git/config": config, "/ws/src/a.ts": "a", "/ws/.gitignore": "" });

  it("asks when the config holds a credential: the grep tool, rg --hidden and grep -r", () => {
    const ctx = repo(TOKEN_CONFIG);
    expect(judgeIn(ctx, "grep", { pattern: "x-access-token" })).toBe("ask/protectedPath");
    expect(bridgeAutoAllows("readOnly", "grep", true, { pattern: "x" }, ctx)).toBe(false);
    expect(bash(ctx, "rg --hidden x-access-token")).toBe("ask/protectedPath");
    expect(bash(ctx, "grep -r x-access-token .")).toBe("ask/protectedPath");
  });

  it("controls: a plain config, rg without --hidden, git grep and a narrower search do not ask", () => {
    const plain = repo("[core]\n\tbare = false\n[remote]\n\turl = git@example.com:a/b.git\n");
    expect(judgeIn(plain, "grep", { pattern: "x" })).toBe("allow/readOnly");
    expect(bridgeAutoAllows("readOnly", "grep", true, { pattern: "x" }, plain)).toBe(true);
    expect(bash(plain, "grep -rn x .")).toBe("allow/readOnlyShell");
    const ctx = repo(TOKEN_CONFIG);
    expect(bash(ctx, "rg x-access-token")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "git grep x-access-token")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "grep -r --exclude-dir=.git x .")).toBe("allow/readOnlyShell");
    expect(judgeIn(ctx, "grep", { pattern: "x", path: "src" })).toBe("allow/readOnly");
    expect(judgeIn(ctx, "grep", { pattern: "x", glob: "*.ts" })).toBe("allow/readOnly");
  });
});

describe("symbolic links whose target cannot be told fail closed", () => {
  const nodes: Record<string, FakeNode> = {
    "/home/u/.kube/config": "token",
    "/home/u/.kube/cache/x.json": "{}",
    "/ws/d/a.txt": "a",
    "/ws/cfg": { link: "/home/u/.kube/cache" },
    "/ws/dangling": { link: "/home/u/missing/target" },
    "/ws/a.txt": "a",
  };
  const ctx = onDisk(nodes);

  it("a path with more `..` after links than are followed asks, in ask and plan mode", () => {
    for (const pad of [0, 62, 63, 70]) {
      const command = `cat ${"d/../".repeat(pad)}cfg/../config`;
      expect({ pad, d: bash(ctx, command) }).toEqual({ pad, d: "ask/protectedPath" });
      expect({ pad, d: bash(ctx, command, "plan") }).toEqual({ pad, d: "ask/protectedPath" });
    }
    // Control: many `..` without a link before them, under the limit, still read without asking.
    expect(bash(ctx, `cat ${"d/../".repeat(10)}a.txt`)).toBe("allow/readOnlyShell");
  });

  it("a path whose real path cannot be resolved asks, for the shell, the read tool, the bridge and edits", () => {
    expect(bash(ctx, "cat dangling")).toBe("ask/protectedPath");
    expect(judgeIn(ctx, "read", { path: "dangling" })).toBe("ask/protectedPath");
    expect(bridgeAutoAllows("readOnly", "read", true, { path: "dangling" }, ctx)).toBe(false);
    expect(judgeIn(ctx, "write", { path: "dangling", content: "x" }, "acceptEdits")).toBe("ask/protectedPath");
    const request = createApprovalRequest({ toolCallId: "t", toolName: "read", input: { path: "dangling" } }, ctx);
    expect(request.path?.unresolved).toBe(true);
    // Controls: a missing name below an existing folder resolves through its parent.
    expect(judgeIn(ctx, "write", { path: "d/new.txt", content: "x" }, "acceptEdits")).toBe("allow/acceptEdits");
    expect(judgeIn(ctx, "read", { path: "a.txt" })).toBe("allow/readOnly");
  });

  it("a recursive search that meets a folder it cannot list is unknown", () => {
    const fs = fakeFs({ ...nodes, "/ws/deep/x/.env": "s" });
    const blind = { ...fs, list: (p: string) => (p === "/ws/deep/x" ? undefined : fs.list(p)) };
    const blindCtx = onDisk(nodes, { fs: blind, realPath: fs.realPath });
    expect(bash(blindCtx, "grep -r TOKEN .")).toBe("ask/protectedPath");
    const request = createApprovalRequest(
      { toolCallId: "t", toolName: "grep", input: { pattern: "TOKEN", path: "." } },
      blindCtx,
    );
    expect(request.path?.searchReach).toBe("unknown");
    // Control: the same search below the folder it can list.
    expect(bash(blindCtx, "grep -r TOKEN d")).toBe("allow/readOnlyShell");
  });
});
