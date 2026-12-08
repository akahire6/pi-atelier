import { describe, expect, it } from "vitest";
import { type FakeNode, fakeFs } from "./testing/fakeFs";
import {
  expandShellGlob,
  gitConfigHoldsCredential,
  namePattern,
  rgGlobRoot,
  type TreeFilter,
  treeReaches,
} from "./treeScan";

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
        { ...PI_GREP, globs: [{ glob }], globRoot: "" },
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

describe("ripgrep globs that name a path (security review 2026-12-08)", () => {
  const isSecret = (p: string) => p.endsWith("/.env");
  const PI_GREP: TreeFilter = { hidden: true, gitignore: true };
  const fs = fakeFs({
    "/ws/.git/HEAD": "r",
    "/ws/.gitignore": ".env\n",
    "/ws/backend/.env": "s",
    "/ws/backend/app.js": "a",
  });

  it("are matched against the path relative to rg's working directory, not to the search root", () => {
    // `rg --glob backend/.env -- x /ws/backend`, run in /ws: rg names the file backend/.env and reads it.
    const pi = (glob: string, globRoot: string | undefined) =>
      treeReaches(
        "/ws/backend",
        { ...PI_GREP, globs: [{ glob }], ...(globRoot === undefined ? {} : { globRoot }) },
        fs,
        isSecret,
      );
    expect(pi("backend/.env", "backend")).toBe(true);
    expect(pi("/backend/.env", "backend")).toBe(true);
    expect(pi("**/backend/.env", "backend")).toBe(true);
    expect(pi("backend/*.js", "backend")).toBe(false);
    // A base-name glob (also behind `**/`) matches wherever the file is.
    expect(pi(".env", "backend")).toBe(true);
    expect(pi("**/.env", "backend")).toBe(true);
    // Unknown root: a glob with a `/` cannot be judged; a base-name glob (also behind `**/`) can.
    expect(pi("backend/.env", undefined)).toBeUndefined();
    expect(pi("**/*.js", undefined)).toBe(false);
    // A negated path glob excludes only what rg names that way.
    const neg = (glob: string) =>
      treeReaches("/ws", { hidden: true, gitignore: false, globs: [{ glob }], globRoot: "" }, fs, isSecret);
    expect(neg("!backend/.env")).toBe(false);
    expect(neg("!.env")).toBe(false);
    expect(
      treeReaches(
        "/ws/backend",
        { hidden: true, gitignore: false, globs: [{ glob: "!.env/" }], globRoot: "backend" },
        fs,
        isSecret,
      ),
    ).toBe(true);
  });

  it("rgGlobRoot names the root the way ripgrep strips it", () => {
    expect(rgGlobRoot("/ws/backend", "/ws")).toBe("backend");
    expect(rgGlobRoot("/ws", "/ws")).toBe("");
    expect(rgGlobRoot(".", "/ws")).toBe("");
    expect(rgGlobRoot("./", "/ws")).toBe("");
    expect(rgGlobRoot("./src", "/ws")).toBe("src");
    expect(rgGlobRoot("src/", "/ws")).toBe("src");
    expect(rgGlobRoot("../other", "/ws")).toBe("../other");
    expect(rgGlobRoot("/elsewhere/x", "/ws")).toBe("/elsewhere/x");
    // ripgrep strips its working directory as text: /ws2 below /ws is named "2".
    expect(rgGlobRoot("/ws2/x", "/ws")).toBe("2/x");
    // A root above the working directory names entries in two ways: unknown.
    expect(rgGlobRoot("/", "/ws")).toBeUndefined();
    expect(rgGlobRoot("/ws/backend", undefined)).toBeUndefined();
  });
});

describe("grep --exclude before --include (security review 2026-12-08)", () => {
  const isSecret = (p: string) => p.endsWith("/.env");
  const fs = fakeFs({ "/ws/.env": "s", "/ws/notes.txt": "n" });
  const GREP_R: TreeFilter = { hidden: true, gitignore: false };

  it("GNU grep reads files that match neither list unless an --include came first", () => {
    const gnuOrder = { ...GREP_R, include: ["*.txt"], exclude: ["zzz"], excludeBeforeInclude: true };
    expect(treeReaches("/ws", gnuOrder, fs, isSecret)).toBe(true);
    // The exclude still applies to what it names.
    expect(treeReaches("/ws", { ...gnuOrder, exclude: [".env"] }, fs, isSecret)).toBe(false);
    // Control: --include first narrows in both GNU and BSD grep.
    expect(treeReaches("/ws", { ...GREP_R, include: ["*.txt"], exclude: ["zzz"] }, fs, isSecret)).toBe(false);
  });
});
