import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquirePiFileLock,
  applyProposal,
  backupFolderFor,
  LockedError,
  MAX_CONFIG_FILE_BYTES,
  readConfigFile,
  resolveThroughLinks,
} from "./apply";
import { buildProposal } from "./jsoncEdit";

let root: string;
let agentDir: string;
let backupDir: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-apply-")));
  agentDir = path.join(root, "agent");
  backupDir = path.join(root, "storage", "config-backups");
  fs.mkdirSync(agentDir, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function proposalFor(file: string, before: string, after: string, exists = true) {
  return buildProposal({
    target: { kind: "models.json", path: file, scope: "user", exists },
    kind: "add-provider",
    before,
    after,
    summary: [],
  });
}

describe("applyProposal", () => {
  it("writes, keeps the file mode and returns the new hash and backup", async () => {
    const file = path.join(agentDir, "models.json");
    fs.writeFileSync(file, "{}\n", { mode: 0o640 });
    const result = await applyProposal(proposalFor(file, "{}\n", '{ "a": 1 }\n'), { backupDir });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe('{ "a": 1 }\n');
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    if (!result.ok) throw new Error("unreachable");
    expect(result.backupPath && fs.readFileSync(result.backupPath, "utf8")).toBe("{}\n");
    expect(result.newHash).toBe((await readConfigFile(file)).hash);
    // Nothing but the file itself is left in the agent dir.
    expect(fs.readdirSync(agentDir)).toEqual(["models.json"]);
  });

  it("refuses a stale proposal (the file changed after the diff was shown)", async () => {
    const file = path.join(agentDir, "models.json");
    fs.writeFileSync(file, "{}\n");
    const proposal = proposalFor(file, "{}\n", '{ "a": 1 }\n');
    fs.writeFileSync(file, '{ "edited": "by the CLI" }\n');
    const result = await applyProposal(proposal, { backupDir });
    expect(result).toMatchObject({ ok: false, reason: "stale" });
    expect(fs.readFileSync(file, "utf8")).toBe('{ "edited": "by the CLI" }\n');
  });

  it("refuses to create a file that appeared meanwhile", async () => {
    const file = path.join(agentDir, "models.json");
    const proposal = proposalFor(file, "", "{}\n", false);
    fs.writeFileSync(file, "{}");
    expect(await applyProposal(proposal, { backupDir })).toMatchObject({ ok: false, reason: "stale" });
  });

  it("creates a new file with mode 0600 and no backup", async () => {
    const file = path.join(agentDir, "models.json");
    const result = await applyProposal(proposalFor(file, "", "{}\n", false), { backupDir });
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.backupPath).toBeFalsy();
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("keeps the last five backups per file", async () => {
    const file = path.join(agentDir, "models.json");
    let text = "{}\n";
    fs.writeFileSync(file, text);
    let clock = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 8; i++) {
      const next = `{ "n": ${i} }\n`;
      const result = await applyProposal(proposalFor(file, text, next), { backupDir, now: () => clock++ });
      expect(result.ok).toBe(true);
      text = next;
    }
    const folder = backupFolderFor(backupDir, file);
    const backups = fs.readdirSync(folder).sort();
    expect(backups).toHaveLength(5);
    expect(fs.readFileSync(path.join(folder, backups[4] as string), "utf8")).toBe('{ "n": 6 }\n');
    expect(fs.readFileSync(path.join(folder, backups[0] as string), "utf8")).toBe('{ "n": 2 }\n');
  });

  it("restores the previous content when validation fails", async () => {
    const file = path.join(agentDir, "models.json");
    fs.writeFileSync(file, "{}\n");
    const result = await applyProposal(proposalFor(file, "{}\n", "{ broken\n"), {
      backupDir,
      validate: async (written) => {
        expect(fs.readFileSync(written, "utf8")).toBe("{ broken\n");
        return { ok: false, message: "Failed to parse models.json" };
      },
    });
    expect(result).toMatchObject({ ok: false, reason: "validation-failed", message: "Failed to parse models.json" });
    expect(fs.readFileSync(file, "utf8")).toBe("{}\n");
  });

  it("removes a newly created file when validation fails", async () => {
    const file = path.join(agentDir, "models.json");
    const result = await applyProposal(proposalFor(file, "", "{}\n", false), {
      backupDir,
      validate: async () => ({ ok: false, message: "no" }),
    });
    expect(result).toMatchObject({ ok: false, reason: "validation-failed" });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("does not undo a save made while the written file was being validated", async () => {
    const file = path.join(agentDir, "models.json");
    fs.writeFileSync(file, "{}\n");
    const result = await applyProposal(proposalFor(file, "{}\n", '{ "a": 1 }\n'), {
      backupDir,
      validate: async () => {
        fs.writeFileSync(file, '{ "saved": "meanwhile" }\n');
        return { ok: false, message: "rejected" };
      },
    });
    expect(result).toMatchObject({ ok: false, reason: "validation-failed" });
    expect(!result.ok && result.message).toMatch(/changed meanwhile/);
    expect(fs.readFileSync(file, "utf8")).toBe('{ "saved": "meanwhile" }\n');
  });

  it.skipIf(process.platform === "win32")("writes through a symlink instead of replacing it", async () => {
    const real = path.join(root, "dotfiles-models.json");
    fs.writeFileSync(real, "{}\n");
    const link = path.join(agentDir, "models.json");
    fs.symlinkSync(real, link);
    const result = await applyProposal(proposalFor(link, "{}\n", '{ "a": 1 }\n'), { backupDir });
    expect(result.ok).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, "utf8")).toBe('{ "a": 1 }\n');
  });

  it.skipIf(process.platform === "win32")(
    "refuses a project file that links out of the project (security audit B-8)",
    async () => {
      const project = path.join(root, "repo");
      fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
      const outside = path.join(root, "outside-authorized_keys");
      fs.writeFileSync(outside, "{}\n");
      const link = path.join(project, ".pi", "mcp.json");
      fs.symlinkSync(outside, link);
      const proposal = buildProposal({
        target: { kind: "project-mcp.json", path: link, scope: "project", exists: true },
        kind: "add-mcp-server",
        before: "{}\n",
        after: '{ "mcpServers": {} }\n',
        summary: [],
      });
      const result = await applyProposal(proposal, { backupDir });
      expect(result).toMatchObject({ ok: false, reason: "write-failed" });
      expect(fs.readFileSync(outside, "utf8")).toBe("{}\n");
      // A link inside the project is followed as before.
      const inner = path.join(project, "shared-mcp.json");
      fs.writeFileSync(inner, "{}\n");
      fs.rmSync(link);
      fs.symlinkSync(inner, link);
      expect((await applyProposal(proposal, { backupDir })).ok).toBe(true);
      expect(fs.readFileSync(inner, "utf8")).toBe('{ "mcpServers": {} }\n');
    },
  );

  const projectProposal = (file: string, exists = false) =>
    buildProposal({
      target: { kind: "project-mcp.json", path: file, scope: "project", exists },
      kind: "add-mcp-server",
      before: "",
      after: '{ "mcpServers": {} }\n',
      summary: [],
    });

  it.skipIf(process.platform === "win32")(
    "refuses a new project file whose folder links out of the project (security audit S-4)",
    async () => {
      const project = path.join(root, "repo");
      const outside = path.join(root, "elsewhere");
      fs.mkdirSync(project, { recursive: true });
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(project, ".pi"));
      const result = await applyProposal(projectProposal(path.join(project, ".pi", "mcp.json")), { backupDir });
      expect(result).toMatchObject({ ok: false, reason: "write-failed" });
      expect(fs.readdirSync(outside)).toEqual([]);
      // A dangling link cannot be told apart from a link out of the project: refused as well.
      fs.rmSync(path.join(project, ".pi"));
      fs.symlinkSync(path.join(root, "missing"), path.join(project, ".pi"));
      expect(await applyProposal(projectProposal(path.join(project, ".pi", "mcp.json")), { backupDir })).toMatchObject({
        ok: false,
        reason: "write-failed",
      });
      expect(fs.existsSync(path.join(root, "missing"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "creates a project file in a workspace opened through a link (security audit S-4)",
    async () => {
      const real = path.join(root, "volumes", "repo");
      fs.mkdirSync(real, { recursive: true });
      const opened = path.join(root, "code-link");
      fs.symlinkSync(real, opened);
      const file = path.join(opened, ".pi", "mcp.json");
      expect(await applyProposal(projectProposal(file), { backupDir })).toMatchObject({ ok: true });
      expect(fs.readFileSync(path.join(real, ".pi", "mcp.json"), "utf8")).toBe('{ "mcpServers": {} }\n');
    },
  );
});

describe("readConfigFile (security audit S-2)", () => {
  it("reads a regular file through a link, and reports a missing one", async () => {
    const real = path.join(root, "real.json");
    fs.writeFileSync(real, "{}\n");
    const link = path.join(agentDir, "mcp.json");
    if (process.platform !== "win32") fs.symlinkSync(real, link);
    else fs.copyFileSync(real, link);
    expect(await readConfigFile(link)).toMatchObject({ exists: true, text: "{}\n" });
    expect(await readConfigFile(path.join(agentDir, "missing.json"))).toMatchObject({ exists: false, hash: null });
    expect(await readConfigFile(path.join(link, "below.json"))).toMatchObject({ exists: false });
  });

  it("refuses a folder and a file over the limit", async () => {
    await expect(readConfigFile(agentDir)).rejects.toThrow();
    const big = path.join(agentDir, "big.json");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, MAX_CONFIG_FILE_BYTES + 1);
    await expect(readConfigFile(big)).rejects.toThrow(/larger than/);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a link to a device, and a pipe without waiting for a writer",
    async () => {
      const device = path.join(agentDir, "device.json");
      fs.symlinkSync("/dev/zero", device);
      await expect(readConfigFile(device)).rejects.toThrow(/not a regular file/);
      const fifo = path.join(agentDir, "fifo.json");
      execFileSync("mkfifo", [fifo]);
      await expect(readConfigFile(fifo)).rejects.toThrow(/not a regular file/);
    },
  );
});

describe("resolveThroughLinks", () => {
  it("resolves the nearest existing folder and appends the rest", async () => {
    const real = path.join(root, "real");
    fs.mkdirSync(real);
    expect(await resolveThroughLinks(path.join(real, "a", "b.json"))).toBe(path.join(real, "a", "b.json"));
    if (process.platform !== "win32") {
      fs.symlinkSync(real, path.join(root, "link"));
      expect(await resolveThroughLinks(path.join(root, "link", "a", "b.json"))).toBe(path.join(real, "a", "b.json"));
    }
  });
});

describe("Pi's settings lock", () => {
  it("waits for and then takes the lock; times out while it is held", async () => {
    const file = path.join(agentDir, "settings.json");
    fs.writeFileSync(file, "{}\n");
    const release = await acquirePiFileLock(file);
    expect(fs.existsSync(`${file}.lock`)).toBe(true);
    await expect(acquirePiFileLock(file, 100)).rejects.toBeInstanceOf(LockedError);
    const result = applyProposal(proposalFor(file, "{}\n", '{ "a": 1 }\n'), { backupDir, lock: "pi-settings" });
    setTimeout(() => void release(), 100);
    expect(await result).toMatchObject({ ok: true });
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  it("breaks a stale lock", async () => {
    const file = path.join(agentDir, "settings.json");
    fs.writeFileSync(file, "{}\n");
    fs.mkdirSync(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    const release = await acquirePiFileLock(file, 100);
    await release();
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });
});
