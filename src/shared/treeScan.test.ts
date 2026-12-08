import { describe, expect, it } from "vitest";
import { type FakeNode, fakeFs } from "./testing/fakeFs";
import { expandShellGlob, gitConfigHoldsCredential, namePattern, type TreeFilter, treeReaches } from "./treeScan";

type Node = FakeNode;

describe("namePattern", () => {
  it("reads bash and fnmatch patterns", () => {
    const re = (p: string, leadingDot = false) => namePattern(p, { leadingDot });
    expect(re("*.ts")?.test("a.ts")).toBe(true);
    expect(re("*.ts")?.test("a.tsx")).toBe(false);
    expect(re("*", true)?.test(".env")).toBe(false);
    expect(re("*")?.test(".env")).toBe(true);
    expect(re(".*", true)?.test(".env")).toBe(true);
    expect(re("[!a]*")?.test("bcd")).toBe(true);
    expect(re("[!a]*")?.test("abc")).toBe(false);
    expect(re("[[:digit:]]x")?.test("7x")).toBe(true);
    expect(re("k[e-f]y.pe?")?.test("key.pem")).toBe(true);
    expect(re("[]]")?.test("]")).toBe(true);
    expect(re("a[")?.test("a[")).toBe(true);
    expect(re("[[:nope:]]")).toBeUndefined();
  });
});

describe("expandShellGlob", () => {
  const fs = fakeFs({
    "/ws/a.txt": "a",
    "/ws/b.txt": "b",
    "/ws/.env": "SECRET",
    "/ws/key.pem": "pem",
    "/ws/sub/c.txt": "c",
    "/ws/lnk": { link: "/out" },
    "/out/secret.txt": "outside",
  });

  it("expands like bash: no dotfiles unless the pattern starts with a dot, relative stays relative", () => {
    expect(expandShellGlob("*.txt", "/ws", fs)).toEqual(["a.txt", "b.txt"]);
    expect(expandShellGlob("*", "/ws", fs)).toEqual(["a.txt", "b.txt", "key.pem", "lnk", "sub"]);
    expect(expandShellGlob(".e*", "/ws", fs)).toEqual([".env"]);
    expect(expandShellGlob("k*", "/ws", fs)).toEqual(["key.pem"]);
    expect(expandShellGlob("*/c.txt", "/ws", fs)).toEqual(["sub/c.txt"]);
    expect(expandShellGlob("/out/*", "/ws", fs)).toEqual(["/out/secret.txt"]);
  });

  it("follows links to folders, as bash does", () => {
    expect(expandShellGlob("lnk/*", "/ws", fs)).toEqual(["lnk/secret.txt"]);
    expect(expandShellGlob("*/secret.txt", "/ws", fs)).toEqual(["lnk/secret.txt"]);
  });

  it("no match is an empty list; an unreadable or too large expansion is unknown", () => {
    expect(expandShellGlob("*.nope", "/ws", fs)).toEqual([]);
    expect(expandShellGlob("[[:nope:]]", "/ws", fs)).toBeUndefined();
    expect(expandShellGlob("*", "/ws", fs, { matches: 2, folders: 64 })).toBeUndefined();
    expect(expandShellGlob("*/*/*", "/ws", fs, { matches: 256, folders: 1 })).toBeUndefined();
  });
});

describe("treeReaches", () => {
  const isSecret = (p: string) => /\/(\.env|[^/]*\.pem|id_rsa)$/.test(p);
  const GREP_R: TreeFilter = { hidden: true, gitignore: false };
  const RG: TreeFilter = { hidden: false, gitignore: true };
  const PI_GREP: TreeFilter = { hidden: true, gitignore: true };

  const repo = (extra: Record<string, Node> = {}) =>
    fakeFs({
      "/ws/.git/HEAD": "ref",
      "/ws/.gitignore": ".env\nnode_modules/\n*.pem\n",
      "/ws/.env": "SECRET",
      "/ws/key.pem": "pem",
      "/ws/src/a.ts": "a",
      "/ws/node_modules/pkg/k.pem": "pem",
      "/ws/lnk": { link: "/out" },
      "/out/id_rsa": "key",
      ...extra,
    });

  it("grep -r reads everything below the folder (hidden and ignored files too), but not through links", () => {
    expect(treeReaches("/ws", GREP_R, repo(), isSecret)).toBe(true);
    expect(treeReaches("/ws/src", GREP_R, repo(), isSecret)).toBe(false);
    expect(
      treeReaches("/ws", GREP_R, fakeFs({ "/ws/a.ts": "a", "/ws/lnk": { link: "/out" }, "/out/.env": "s" }), isSecret),
    ).toBe(false);
  });

  it("grep --include / --exclude / --exclude-dir narrow what is read", () => {
    const fs = fakeFs({ "/ws/.env": "s", "/ws/a.ts": "a", "/ws/deps/key.pem": "p" });
    expect(treeReaches("/ws", { ...GREP_R, include: ["*.ts"] }, fs, isSecret)).toBe(false);
    expect(treeReaches("/ws", { ...GREP_R, exclude: [".env"] }, fs, isSecret)).toBe(true);
    expect(treeReaches("/ws", { ...GREP_R, exclude: [".env"], excludeDir: ["deps"] }, fs, isSecret)).toBe(false);
    // An include that cannot be read filters nothing.
    expect(treeReaches("/ws", { ...GREP_R, include: ["[[:nope:]]"] }, fs, isSecret)).toBe(true);
  });

  it("ripgrep skips hidden and gitignored entries inside a git repository", () => {
    expect(treeReaches("/ws", RG, repo(), isSecret)).toBe(false);
    expect(treeReaches("/ws", PI_GREP, repo(), isSecret)).toBe(false);
    // Searching below the root still applies the root's .gitignore.
    expect(treeReaches("/ws/src", PI_GREP, repo({ "/ws/src/.env": "s" }), isSecret)).toBe(false);
    // A secret that is not ignored is read.
    expect(treeReaches("/ws", PI_GREP, repo({ "/ws/src/id_rsa": "k" }), isSecret)).toBe(true);
    // Hidden but not ignored: read with --hidden only.
    const hidden = repo({ "/ws/.config/x.pem2": "", "/ws/.hid/id_rsa": "k" });
    expect(treeReaches("/ws", RG, hidden, isSecret)).toBe(false);
    expect(treeReaches("/ws", PI_GREP, hidden, isSecret)).toBe(true);
  });

  it("does not follow .gitignore outside a repository, after a negation, or with .ignore / .rgignore", () => {
    const noRepo = fakeFs({ "/ws/.gitignore": ".env\n", "/ws/.env": "s" });
    expect(treeReaches("/ws", PI_GREP, noRepo, isSecret)).toBe(true);
    expect(treeReaches("/ws", PI_GREP, repo({ "/ws/.gitignore": ".env\n!keep.pem\n" }), isSecret)).toBe(true);
    expect(treeReaches("/ws", PI_GREP, repo({ "/ws/.ignore": "x\n" }), isSecret)).toBe(true);
    expect(treeReaches("/ws", PI_GREP, repo({ "/ws/src/.rgignore": "", "/ws/src/.env": "s" }), isSecret)).toBe(true);
    // A nested repository does not inherit the outer rules.
    expect(treeReaches("/ws", PI_GREP, repo({ "/ws/sub/.git/HEAD": "r", "/ws/sub/.env": "s" }), isSecret)).toBe(true);
  });

  it("only rules that name an entry are followed; others filter nothing", () => {
    const anchored = repo({ "/ws/.gitignore": "/.env\n", "/ws/src/.env": "s" });
    expect(treeReaches("/ws", PI_GREP, anchored, isSecret)).toBe(true); // src/.env is not ignored
    const pathRule = repo({ "/ws/.gitignore": "config/.env\n", "/ws/config/.env": "s" });
    expect(treeReaches("/ws", PI_GREP, pathRule, isSecret)).toBe(true);
    const dirOnly = repo({ "/ws/.gitignore": ".env/\n" });
    expect(treeReaches("/ws", PI_GREP, dirOnly, isSecret)).toBe(true); // `.env/` ignores folders only
  });

  it("ripgrep globs: a match includes (even ignored or hidden files), the last match wins", () => {
    const fs = repo();
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "*.pem" }] }, fs, isSecret)).toBe(true);
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "*.ts" }] }, fs, isSecret)).toBe(false);
    expect(treeReaches("/ws", { ...RG, globs: [{ glob: ".env" }] }, fs, isSecret)).toBe(true);
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "*.{pem,key}" }] }, fs, isSecret)).toBe(true);
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "[k]ey.pem" }] }, fs, isSecret)).toBe(true);
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "KEY.PEM", caseInsensitive: true }] }, fs, isSecret)).toBe(
      true,
    );
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "*.pem" }, { glob: "!key.pem" }] }, fs, isSecret)).toBe(
      false,
    );
    expect(treeReaches("/ws", { ...GREP_R, globs: [{ glob: "!.env" }, { glob: "!*.pem" }] }, fs, isSecret)).toBe(false);
  });

  it("ripgrep globs and folders: a matching glob enters an ignored folder, others do not", () => {
    const fs = repo({ "/ws/.gitignore": "node_modules/\n", "/ws/.env": "x", "/ws/key.pem": "x" });
    const only = (glob: string) =>
      treeReaches(
        "/ws",
        { ...PI_GREP, globs: [{ glob }] },
        fakeFs({
          "/ws/.git/HEAD": "r",
          "/ws/.gitignore": "node_modules/\n",
          "/ws/node_modules/pkg/k.pem": "p",
          "/ws/src/a.ts": "a",
        }),
        isSecret,
      );
    expect(only("**/*.pem")).toBe(false);
    expect(only("node_modules/**")).toBe(false);
    expect(only("*")).toBe(true);
    expect(only("**")).toBe(true);
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "*.ts" }] }, fs, isSecret)).toBe(false);
  });

  it("a glob that cannot be read includes everything", () => {
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "[[:nope:]]x" }] }, repo(), isSecret)).toBe(true);
  });

  it("gives up past the limit", () => {
    const many: Record<string, Node> = {};
    for (let k = 0; k < 50; k++) many[`/ws/d${k}/f.txt`] = "x";
    expect(treeReaches("/ws", GREP_R, fakeFs(many), isSecret, 40)).toBeUndefined();
    expect(treeReaches("/ws", GREP_R, fakeFs(many), isSecret, 1000)).toBe(false);
    expect(treeReaches("/nope", GREP_R, fakeFs(many), isSecret)).toBeUndefined();
  });

  it("of a .git folder, judges only config, and only when it holds a credential", () => {
    const fs = fakeFs({ "/ws/.git/id_rsa": "x", "/ws/a.txt": "a" });
    expect(treeReaches("/ws", GREP_R, fs, isSecret)).toBe(false);
    const isConfig = (p: string) => p.endsWith("/.git/config");
    const token = "[remote]\n\turl = https://x-access-token:T@example.com/a/b\n";
    const repoWith = (config: string) => fakeFs({ "/ws/.git/config": config, "/ws/a.txt": "a" });
    expect(treeReaches("/ws", GREP_R, repoWith(token), isConfig)).toBe(true);
    expect(treeReaches("/ws", PI_GREP, repoWith(token), isConfig)).toBe(true);
    expect(treeReaches("/ws", GREP_R, repoWith("[core]\n\tbare = false\n"), isConfig)).toBe(false);
    // Hidden folders skipped, `--exclude-dir`, a whitelist glob, and `git grep` do not read it.
    expect(treeReaches("/ws", RG, repoWith(token), isConfig)).toBe(false);
    expect(treeReaches("/ws", { ...GREP_R, excludeDir: [".git"] }, repoWith(token), isConfig)).toBe(false);
    expect(treeReaches("/ws", { ...PI_GREP, globs: [{ glob: "*.ts" }] }, repoWith(token), isConfig)).toBe(false);
    expect(treeReaches("/ws", { ...GREP_R, skipsGitDir: true }, repoWith(token), isConfig)).toBe(false);
  });
});

describe("gitConfigHoldsCredential", () => {
  it("finds a token in a URL, an extraheader or a token key; plain remotes are not credentials", () => {
    for (const text of [
      "[remote]\n\turl = https://x-access-token:T@example.com/a/b",
      "[remote]\n\turl = https://ghp_T@example.com/a/b",
      "[remote]\n\tpushurl = ssh://user:pw@example.com/a",
      '[http "https://example.com/"]\n\textraheader = AUTHORIZATION: basic T',
      "[hub]\n\toauthtoken = T",
      "[sendemail]\n\tsmtpPass = T",
      undefined,
    ]) {
      expect({ text, holds: gitConfigHoldsCredential(text) }).toEqual({ text, holds: true });
    }
    for (const text of [
      "[core]\n\tbare = false",
      "[remote]\n\turl = git@example.com:a/b.git",
      "[remote]\n\turl = ssh://git@example.com/a/b",
      "[remote]\n\turl = https://example.com/a/b",
      "[credential]\n\thelper = store\n[user]\n\temail = a@example.com",
    ]) {
      expect({ text, holds: gitConfigHoldsCredential(text) }).toEqual({ text, holds: false });
    }
  });
});

describe("patterns from a repository or a model do not stall the host (audit R-1)", () => {
  const pattern = `${"*a".repeat(24)}*b`;
  const longName = "a".repeat(120);

  it("a .gitignore line, a ripgrep glob and a shell glob are matched in linear time", () => {
    const fs = fakeFs({
      "/ws/.git/HEAD": "ref",
      "/ws/.gitignore": `${pattern}\n`,
      [`/ws/${longName}`]: "x",
      "/ws/.env": "s",
    });
    const t0 = performance.now();
    expect(treeReaches("/ws", { hidden: true, gitignore: true }, fs, (p) => p.endsWith("/.env"))).toBe(true);
    expect(treeReaches("/ws", { hidden: false, gitignore: false, globs: [{ glob: pattern }] }, fs, () => true)).toBe(
      false,
    );
    expect(expandShellGlob(pattern, "/ws", fs)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
