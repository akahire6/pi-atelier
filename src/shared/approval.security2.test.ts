// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${…}" in shell command lines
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
  mayChangeDisk,
  type RequestContext,
  suggestRules,
  toRule,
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

describe("names that case-insensitive file systems fold to a protected or secret name", () => {
  const ch = (...codes: number[]) => String.fromCharCode(...codes);
  const LONG_S = ch(0x17f);
  const ctx = onDisk({ "/ws/src/a.ts": "a", "/home/u/.kube/config": "token" });

  it("writing one asks in Auto-edit, as the ASCII name does", () => {
    for (const path of [
      `.v${LONG_S}code/tasks.json`,
      `.gitattribute${LONG_S}`,
      `.gitmodule${LONG_S}`,
      `.hu${LONG_S}ky/pre-commit`,
      `.g${ch(0x131)}t/hooks/pre-commit`,
      `.g${ch(0x130)}t/config`,
      `.${ch(0xff45, 0xff4e, 0xff56)}`, // full-width letters
      ".vscode/tasks.json",
    ]) {
      expect({ path, d: judgeIn(ctx, "write", { path, content: "{}" }, "acceptEdits") }).toEqual({
        path,
        d: "ask/protectedPath",
      });
    }
    // Control: an ordinary new file still writes without asking.
    expect(judgeIn(ctx, "write", { path: `src/caf${ch(0xe9)}.ts`, content: "x" }, "acceptEdits")).toBe(
      "allow/acceptEdits",
    );
  });

  it("reading one asks, and the bridge sends it to the host", () => {
    for (const path of [
      `/home/u/.${ch(0x212a)}ube/config`,
      `.con${ch(0xfb01)}g/gh/hosts.yml`,
      `${LONG_S}ecrets.json`,
    ]) {
      expect({ path, d: judgeIn(ctx, "read", { path }) }).toEqual({ path, d: "ask/protectedPath" });
      expect({ path, d: bridgeAutoAllows("readOnly", "read", true, { path }, ctx) }).toEqual({ path, d: false });
    }
  });

  it("a deny rule for a path also matches the folded name", () => {
    const deny = toRule(
      { kind: "path", glob: "**/secret/**", tools: ["read"] },
      { id: "d", scope: "user", effect: "deny" },
    );
    expect(judgeIn(ctx, "read", { path: `${LONG_S}ecret/x.txt` }, "ask", [deny])).toBe("deny/denyRule");
    expect(judgeIn(ctx, "read", { path: "other/x.txt" }, "ask", [deny])).toBe("allow/readOnly");
  });
});

describe("ripgrep globs with a `/` are matched relative to rg's working directory", () => {
  const ctx = onDisk({
    "/ws/.git/HEAD": "ref",
    "/ws/.gitignore": ".env\n",
    "/ws/backend/.env": "API_KEY=s",
    "/ws/backend/app.js": "KEY",
  });
  const grepTool = { pattern: "KEY", path: "backend", glob: "backend/.env" };

  it("the grep tool asks in every mode, and the bridge does not run it on its own", () => {
    expect(bridgeAutoAllows("readOnly", "grep", true, grepTool, ctx)).toBe(false);
    for (const mode of ["ask", "acceptEdits", "plan"] as const) {
      expect({ mode, d: judgeIn(ctx, "grep", grepTool, mode) }).toEqual({ mode, d: "ask/protectedPath" });
    }
    const request = createApprovalRequest({ toolCallId: "t", toolName: "grep", input: grepTool }, ctx);
    expect(fmt(decide(request, { mode: "ask", rules: [], workspaceTrusted: false }))).toBe("ask/protectedPath");
    // Pi's own working directory is what rg uses, when the bridge knows it.
    const elsewhere = { ...ctx, processCwd: "/somewhere" };
    expect(bridgeAutoAllows("readOnly", "grep", true, { ...grepTool, glob: "ws/backend/.env" }, elsewhere)).toBe(true);
    // A search root above rg's working directory: rg names some entries relative to it and others not.
    const above = { ...ctx, processCwd: "/ws/backend" };
    expect(bridgeAutoAllows("readOnly", "grep", true, { ...grepTool, path: "." }, above)).toBe(false);
  });

  it("rg in the shell asks for every way of writing the glob", () => {
    for (const command of [
      "rg --glob=backend/.env KEY backend",
      "rg -gbackend/.env KEY backend",
      "rg -g backend/.env KEY backend",
      "rg --iglob=BACKEND/.ENV KEY backend",
      "rg --glob=/backend/.env KEY ./backend",
      "rg --glob='**/backend/.env' KEY /ws/backend",
      "rg -g '*.js' --iglob=backend/.env KEY backend",
    ]) {
      expect({ command, d: bash(ctx, command) }).toEqual({ command, d: "ask/protectedPath" });
      expect({ command, d: bash(ctx, command, "plan") }).toEqual({ command, d: "ask/protectedPath" });
    }
  });

  it("controls: base-name globs, path globs that name no secret, and an unknown working directory", () => {
    expect(judgeIn(ctx, "grep", { pattern: "KEY", path: "backend", glob: "*.js" })).toBe("allow/readOnly");
    expect(judgeIn(ctx, "grep", { pattern: "KEY", path: "backend", glob: "**/*.js" })).toBe("allow/readOnly");
    expect(judgeIn(ctx, "grep", { pattern: "KEY", glob: "backend/*.js" })).toBe("allow/readOnly");
    expect(bash(ctx, "rg -g '*.js' KEY backend")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "rg --glob=backend/*.js KEY backend")).toBe("allow/readOnlyShell");
    // ripgrep adds --iglob after --glob: the later --glob below does not win over it.
    expect(bash(ctx, "rg --iglob='*.env' -g '!*.env' KEY backend")).toBe("ask/protectedPath");
    // Without a real path the working directory rg names paths from is unknown: a path glob asks.
    const textOnly = { ...ctx, realPath: undefined };
    expect(judgeIn(textOnly, "grep", { pattern: "KEY", path: "backend", glob: "backend/*.js" })).toBe(
      "ask/protectedPath",
    );
    expect(judgeIn(textOnly, "grep", { pattern: "KEY", path: "backend", glob: "*.js" })).toBe("allow/readOnly");
  });
});

describe("grep --exclude before --include reads what GNU grep reads", () => {
  const ctx = onDisk({ "/ws/.env": "TOKEN=s", "/ws/notes.txt": "TOKEN" });

  it("an --exclude before the first --include does not narrow the read set", () => {
    for (const command of [
      "grep -r --exclude=zzz --include=*.txt TOKEN .",
      "grep -rn --exclude=README --include=*.md --include=*.txt TOKEN .",
      "grep -r --exclude zzz --include '*.txt' TOKEN .",
    ]) {
      expect({ command, d: bash(ctx, command) }).toEqual({ command, d: "ask/protectedPath" });
    }
  });

  it("controls: an --include first, or an --exclude that names the secret, still narrow", () => {
    expect(bash(ctx, "grep -r --include=*.txt TOKEN .")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "grep -r --include=*.txt --exclude=zzz TOKEN .")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "grep -r --exclude=.env --include=*.txt TOKEN .")).toBe("allow/readOnlyShell");
  });
});

describe("git diff with two folders reads them whole outside a work tree", () => {
  const ctx = onDisk({ "/ws/.env": "TOKEN=s", "/ws/src/a.txt": "a", "/ws/empty": null, "/ws/lib/b.txt": "b" });

  it("asks when one of the two folders holds a secret, in ask and plan mode", () => {
    for (const command of [
      "git diff . empty",
      "git diff src .",
      "git diff --stat -p . src",
      "git --no-pager diff empty .",
      "git diff -- empty .",
      "git diff . empty '*.env'",
    ]) {
      expect({ command, d: bash(ctx, command) }).toEqual({ command, d: "ask/protectedPath" });
      expect({ command, d: bash(ctx, command, "plan") }).toEqual({ command, d: "ask/protectedPath" });
    }
  });

  it("controls: one operand, revisions, and folders without a secret still read without asking", () => {
    expect(bash(ctx, "git diff")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "git diff .")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "git diff HEAD~1 HEAD")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "git diff main -- src")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "git diff src lib")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "git log . empty")).toBe("allow/readOnlyShell");
  });
});

describe("jq filters that name the environment with blanks after `$`", () => {
  const ctx = onDisk({ "/ws/a.json": "{}" });

  it("are not read-only", () => {
    for (const command of [
      "jq -n '$ENV'",
      "jq -n '$ ENV'",
      "jq -n '$\tENV.HOME'",
      "jq -n '$\nENV'",
      "jq -n '$ # note\nENV'",
      "jq -n 'env'",
      "jq -n '$ __prog_args'",
    ]) {
      expect({ command, d: bash(ctx, command) }).toEqual({ command, d: "ask/default" });
    }
  });

  it("controls: ordinary filters and variables bound in the filter still read", () => {
    expect(bash(ctx, "jq '.a' a.json")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "jq '.[] as $x | $x' a.json")).toBe("allow/readOnlyShell");
    expect(bash(ctx, "jq '\"cost: $\" + (.n|tostring)' a.json")).toBe("allow/readOnlyShell");
  });
});

describe("prefix rules never cover the options that run programs or write elsewhere", () => {
  const ctx = onDisk({ "/ws/src/a.ts": "a" });
  const prefix = (text: string) => toRule({ kind: "bashPrefix", prefix: text }, { id: text, scope: "session" });
  const offered = (command: string) => {
    const request = createApprovalRequest({ toolCallId: "s", toolName: "bash", input: { command } }, ctx);
    return suggestRules(request, { mode: "ask", workspaceTrusted: true }).flatMap((s) =>
      s.match.kind === "bashPrefix" ? [s.match.prefix] : [],
    );
  };
  const under = (rule: string, command: string) => judgeIn(ctx, "bash", { command }, "ask", [prefix(rule)]);

  it("are offered only for subcommands on the list", () => {
    expect(offered("git grep --function-context foo")).toEqual(["git grep"]);
    expect(offered("git log --oneline @{u}..")).toEqual(["git log"]);
    expect(offered("go test ./...")).toEqual(["go test"]);
    expect(offered("cargo test --release")).toEqual(["cargo test"]);
    expect(offered("docker ps -a")).toEqual(["docker ps"]);
    for (const command of [
      "git ls-remote --heads",
      "git difftool HEAD~1",
      "git bisect start",
      "git archive HEAD",
      "git rebase main",
      "docker container ls",
      "kubectl get pods",
      "go run main.go",
      "go generate ./...",
      "cargo install x",
      "npm exec x",
      "npm test --script-shell=/bin/sh",
      "git log --output=x",
    ]) {
      expect({ command, prefixes: offered(command) }).toEqual({ command, prefixes: [] });
    }
  });

  it("a stored rule does not cover an option that runs a program or writes a file", () => {
    for (const [rule, command] of [
      ["git grep", "git grep -O'touch m;:' foo"],
      ["git grep", "git grep -nO foo"],
      ["git grep", "git grep --open-files-in-pager=less foo"],
      ["git log", "git log -1 --format=x --output=../outside/x"],
      ["git log", "git log ${HOME:+--output=../outside/x}"],
      ["git log", "git log *"],
      ["git diff", "git diff --no-index ../outside/x a"],
      ["git commit", "git commit -F ../outside/secret"],
      ["git ls-remote", "git ls-remote --upload-pack='touch m;:' ."],
      ["git ls-remote", "git ls-remote -u 'touch m;:' ."],
      ["git difftool", "git difftool -x 'touch m' HEAD"],
      ["git bisect", "git bisect run touch m"],
      ["git archive", "git archive --exec='touch m' HEAD"],
      ["git archive", "git archive -o ../outside/x HEAD"],
      ["git", "git rebase -x 'touch m' main"],
      ["npm test", "npm test --script-shell=../outside/sh"],
      ["npm test", "npm test --prefix=../other"],
      ["npm test", "npm test --unknown-config=x"],
      ["npm test", "npm test -- --outputFile=../outside/x"],
      ["npm run build", "npm run build --node-options=--require=./x.js"],
      ["cargo test", "cargo test --config 'target.x.runner=\"touch m\"'"],
      ["cargo test", "cargo test -Zunstable-options"],
      ["cargo", "cargo install x"],
      ["go test", "go test -exec 'touch m' ./..."],
      ["go test", "go test -toolexec=touch ./..."],
      ["go build", "go build -o ../outside/git ."],
      ["go vet", "go vet -vettool=../outside/x ./..."],
      ["docker container", "docker container run -it x"],
      ["kubectl", "kubectl get secret x -o yaml"],
      ["kubectl logs", "kubectl logs x --server=https://example.invalid"],
      ["pytest", "pytest --junitxml=../outside/x"],
      ["eslint", "eslint -o ../outside/x ."],
      ["tsc", "tsc --outFile ../outside/x.js"],
      ["vitest", "vitest --outputFile=../outside/x"],
    ] as const) {
      expect({ rule, command, d: under(rule, command) }).not.toEqual({ rule, command, d: "allow/allowRule" });
    }
  });

  it("controls: ordinary arguments are still covered, and other CLIs as before", () => {
    for (const [rule, command] of [
      ["git grep", "git grep -n foo -- src"],
      ["git log", "git log --oneline -5"],
      ["git commit", "git commit -m 'fix: x'"],
      ["npm test", "npm test"],
      ["npm test", "npm test --silent -- --watch src/a.test.ts"],
      ["npm run build", "npm run build --if-present"],
      ["pnpm test", "pnpm test --filter x"],
      ["cargo test", "cargo test --release -- --nocapture"],
      ["go test", "go test -run TestX -count=1 ./..."],
      ["pytest", "pytest tests/test_a.py -k x"],
      ["docker ps", "docker ps -a"],
      ["echo", "echo ${HOME#/} plain"],
    ] as const) {
      expect({ rule, command, d: under(rule, command) }).toEqual({ rule, command, d: "allow/allowRule" });
    }
  });
});

describe("calls of one message judged before any of them runs", () => {
  const ctx = onDisk({
    "/ws/.git/HEAD": "ref",
    "/ws/.gitignore": ".env\n",
    "/ws/.env": "s",
    "/ws/src/a.ts": "a",
    "/ws/lnk": { link: "/ws/src" },
  });
  const unsettled = (toolName: string, input: unknown, mode: PermissionMode = "ask", rules: ApprovalRule[] = []) => {
    const request = createApprovalRequest({ toolCallId: "t", toolName, input }, ctx);
    return fmt(decide(request, { mode, rules, workspaceTrusted: true, flags: { diskUnsettled: true } }));
  };

  it("mayChangeDisk: what may change the disk under a later call", () => {
    for (const [tool, input] of [
      ["write", { path: ".gitignore", content: "" }],
      ["edit", { path: "src/.ignore", edits: [] }],
      ["write", { path: `.GIT${String.fromCharCode(0x130)}GNORE`.toLowerCase(), content: "" }],
      ["write", { path: "src/.rgignore", content: "" }],
      ["write", { path: "sub/.git/HEAD", content: "" }],
      ["write", { path: "sub/.git", content: "gitdir: x" }],
      ["bash", { command: "npm test" }],
      ["bash", { command: "ln -s ~/.ssh keys" }],
      ["powershell", { command: "ls" }],
      ["mcp__fs__write_file", {}],
      ["deploy", {}],
      ["read_mcp_resource", { server: "fs", uri: "file:///x" }],
    ] as const) {
      expect({ tool, input, may: mayChangeDisk(tool, input, ctx) }).toEqual({ tool, input, may: true });
    }
    for (const [tool, input] of [
      ["write", { path: "src/b.ts", content: "" }],
      ["edit", { path: "lnk/a.ts", edits: [] }],
      ["bash", { command: "ls -la" }],
      ["bash", { command: "cd /ws && git status" }],
      ["read", { path: "a" }],
      ["grep", { pattern: "x" }],
      ["web_fetch", { url: "https://example.com" }],
      ["codemode", {}],
    ] as const) {
      expect({ tool, input, may: mayChangeDisk(tool, input, ctx) }).toEqual({ tool, input, may: false });
    }
  });

  it("nothing is allowed on the strength of the disk while such a call has not finished", () => {
    expect(unsettled("read", { path: "src/a.ts" })).toBe("ask/batchChange");
    expect(unsettled("grep", { pattern: "x", path: "src" })).toBe("ask/batchChange");
    expect(unsettled("bash", { command: "ls -la" })).toBe("ask/batchChange");
    expect(unsettled("bash", { command: "ls -la" }, "plan")).toBe("ask/batchChange");
    expect(unsettled("write", { path: "src/b.ts", content: "x" }, "acceptEdits")).toBe("ask/batchChange");
    const readRule = toRule({ kind: "path", glob: "/elsewhere/**", tools: ["read"] }, { id: "p", scope: "session" });
    expect(unsettled("read", { path: "/elsewhere/x" }, "ask", [readRule])).toBe("ask/batchChange");
  });

  it("controls: what never looks at the disk still runs; Auto mode is unchanged", () => {
    const npm = toRule({ kind: "bashPrefix", prefix: "npm test" }, { id: "n", scope: "session" });
    expect(unsettled("bash", { command: "npm test" }, "ask", [npm])).toBe("allow/allowRule");
    expect(unsettled("read", { path: "src/a.ts" }, "auto")).toBe("allow/autoMode");
    expect(unsettled("codemode", {})).toBe("allow/orchestrator");
    expect(unsettled("list_mcp_resources", {})).toBe("allow/readOnly");
    expect(unsettled("read", { path: ".env" })).toBe("ask/protectedPath");
    expect(bridgeAutoAllows("readOnly", "read", true, { path: "src/a.ts" }, ctx, false)).toBe(false);
    expect(bridgeAutoAllows("readOnly", "read", true, { path: "src/a.ts" }, ctx, true)).toBe(true);
    expect(bridgeAutoAllows("readOnly", "codemode", true, {}, ctx, false)).toBe(true);
  });
});
