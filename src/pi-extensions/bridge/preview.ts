// Exact before/after previews for `edit` and `write`, computed by dry-running Pi's own tool definitions
// with substituted file operations (docs/design/core.md section 6).
//
//   createEditToolDefinition(cwd, { operations: { access, readFile, writeFile: capture } })
//
// The real tool runs the same code later, so the captured text is what Pi will write, byte for byte, as long
// as the file does not change in between (the host's `expect` check covers that).
//
// Overlay (6.5): calls in one batch execute only after every hook returned, so a second edit to the same file
// must be previewed against the result of the first. Each approved call is kept per path until it executes
// (`forget`), and the current content of a path is "disk + approved calls replayed in order". Replaying (rather
// than caching the result) keeps the overlay right when the disk changes while the user is deciding.
//
// The dry-runs go through Pi's per-file mutation queue. They never nest (path discovery, replay and the final
// run happen one after another), so they cannot deadlock on it.

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access as fsAccess, readFile as fsReadFile } from "node:fs/promises";
import { join } from "node:path";
import { mayTouchDisk } from "@shared/approval";
import { BRIDGE_LIMITS, type GateFilePreview, HASH_ABSENT } from "@shared/protocol/bridge";

const NETWORK_PATH = "No preview: the path is on a network share or a device outside the working directory";

/** The part of a Pi tool definition a dry-run needs. */
export interface DryRunTool {
  execute(
    toolCallId: string,
    params: never,
    signal?: AbortSignal,
    onUpdate?: undefined,
    ctx?: undefined,
  ): Promise<{ details?: unknown }>;
}

export interface EditOperationsLike {
  readFile: (absolutePath: string) => Promise<Buffer>;
  writeFile: (absolutePath: string, content: string) => Promise<void>;
  access: (absolutePath: string) => Promise<void>;
}

export interface WriteOperationsLike {
  writeFile: (absolutePath: string, content: string) => Promise<void>;
  mkdir: (dir: string) => Promise<void>;
}

/** Pi's public tool factories, found by feature detection. Either may be missing in other Pi versions. */
export interface ToolFactories {
  createEditToolDefinition?: (cwd: string, options?: { operations?: EditOperationsLike }) => unknown;
  createWriteToolDefinition?: (cwd: string, options?: { operations?: WriteOperationsLike }) => unknown;
}

export interface FileSystemLike {
  /** File bytes, or null when the file does not exist. Other errors throw. */
  read(absolutePath: string): Promise<Buffer | null>;
  /** Same check as Pi's default edit operations (readable and writable). Throws Pi's error shape. */
  access(absolutePath: string): Promise<void>;
}

export const nodeFileSystem: FileSystemLike = {
  async read(absolutePath) {
    try {
      return await fsReadFile(absolutePath);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw error;
    }
  },
  access: (absolutePath) => fsAccess(absolutePath, fsConstants.R_OK | fsConstants.W_OK),
};

export type FileTool = "edit" | "write";

export interface DryRunResult {
  ok: true;
  /** Absolute path Pi resolved for the call. */
  path: string;
  /** Content the file has now (disk plus approved calls of this batch); null when it does not exist. */
  before: Buffer | null;
  /** Content the tool would write. */
  after: string;
}

export type DryRun = DryRunResult | { ok: false; error: string };

interface OverlayCall {
  id: string;
  tool: FileTool;
  input: unknown;
}

const SENTINEL = Symbol("pia-path-probe");

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asTool(value: unknown): DryRunTool | undefined {
  return value && typeof (value as { execute?: unknown }).execute === "function" ? (value as DryRunTool) : undefined;
}

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function hashOf(content: Buffer | null): string {
  return content === null ? HASH_ABSENT : sha256(content);
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** NUL bytes in the first 8000 bytes, or bytes that are not valid UTF-8. */
export function isBinary(data: Buffer): boolean {
  const head = data.subarray(0, 8000);
  if (head.includes(0)) return true;
  try {
    strictUtf8.decode(data);
    return false;
  } catch {
    return true;
  }
}

/** 1-based number of the first line that differs, or undefined when the texts are equal. */
export function firstChangedLine(before: string | null, after: string): number | undefined {
  if (before === null) return 1;
  if (before === after) return undefined;
  const a = before.split("\n");
  const b = after.split("\n");
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return i + 1;
  }
  return undefined;
}

/** The text Pi's edit tool matches against: BOM removed, line endings normalized to LF. */
export function editableText(content: Buffer): string {
  let text = content.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Builds the protocol preview, honoring the per-side size limit and omitting binary content. */
export function buildFilePreview(
  path: string,
  before: Buffer | null,
  after: string,
  maxBytes: number,
): GateFilePreview {
  const limit = Math.max(0, Math.min(maxBytes, BRIDGE_LIMITS.previewSideBytes));
  const afterBytes = Buffer.byteLength(after, "utf8");
  const preview: GateFilePreview = { kind: "file", path, beforeHash: hashOf(before), afterBytes };
  if (before !== null) preview.beforeBytes = before.length;
  const binary = (before !== null && isBinary(before)) || after.includes("\u0000");
  if (binary) return { ...preview, omitted: "binary" };
  if ((before?.length ?? 0) > limit || afterBytes > limit) return { ...preview, omitted: "tooLarge" };
  const beforeText = before === null ? null : before.toString("utf8");
  const line = firstChangedLine(beforeText, after);
  return { ...preview, before: beforeText, after, ...(line === undefined ? {} : { firstChangedLine: line }) };
}

export class PreviewEngine {
  private readonly overlay = new Map<string, OverlayCall[]>();
  private readonly editFactory: ToolFactories["createEditToolDefinition"];
  private readonly writeFactory: ToolFactories["createWriteToolDefinition"];

  constructor(
    private readonly cwd: string,
    factories: ToolFactories,
    private readonly fs: FileSystemLike = nodeFileSystem,
  ) {
    this.editFactory =
      typeof factories.createEditToolDefinition === "function" ? factories.createEditToolDefinition : undefined;
    this.writeFactory =
      typeof factories.createWriteToolDefinition === "function" ? factories.createWriteToolDefinition : undefined;
  }

  /** True when both tools can be dry-run in this Pi version. */
  get available(): boolean {
    return this.editFactory !== undefined && this.writeFactory !== undefined;
  }

  /**
   * Runs Pi's tool against in-memory content and checks the result. Used once per session to report the
   * `dryRunEdit` capability honestly.
   */
  async selfTest(): Promise<boolean> {
    if (!this.available) return false;
    const base = Buffer.from("alpha\r\nbeta\r\n", "utf8");
    // Never touched: every file operation of the dry-run is substituted.
    const probe = join(this.cwd, `.pia-dry-run-self-test-${process.pid}.txt`);
    const result = await this.runEdit({ path: probe, edits: [{ oldText: "beta", newText: "gamma" }] }, base);
    return result.ok && result.after === "alpha\r\ngamma\r\n";
  }

  /** Before and after content of an `edit` or `write` call, without touching the disk. */
  async dryRun(tool: FileTool, input: unknown): Promise<DryRun> {
    try {
      if (tool === "write") {
        const target = await this.runWrite(input);
        if (!target.ok) return target;
        if (!this.mayRead(target.path)) return { ok: false, error: NETWORK_PATH };
        const before = await this.currentContent(target.path);
        return { ok: true, path: target.path, before, after: target.content };
      }
      const path = await this.resolveEditPath(input);
      if (!path.ok) return path;
      if (!this.mayRead(path.path)) return { ok: false, error: NETWORK_PATH };
      const before = await this.currentContent(path.path);
      const result = await this.runEdit(input, before, path.path);
      if (!result.ok) return result;
      return { ok: true, path: result.path, before, after: result.after };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }

  /**
   * A preview reads the file before anyone approves the call: never at a network or device path outside the working
   * directory, where opening it can send the user's Windows credentials to that host (security audit B-1).
   */
  private mayRead(path: string): boolean {
    return mayTouchDisk(path, { workspaceFolders: [this.cwd] });
  }

  /** Current content of a file: the disk with every approved, not yet executed call of this batch applied. */
  async currentContent(path: string): Promise<Buffer | null> {
    let content = await this.fs.read(path);
    for (const call of this.overlay.get(path) ?? []) {
      if (call.tool === "write") {
        const content_ = (call.input as { content?: unknown }).content;
        if (typeof content_ === "string") content = Buffer.from(content_, "utf8");
        continue;
      }
      if (content === null) continue;
      // A call that no longer applies will fail when it runs as well; later previews ignore it.
      const replayed = await this.runEdit(call.input, content, path);
      if (replayed.ok) content = Buffer.from(replayed.after, "utf8");
    }
    return content;
  }

  /** Records an approved call so later previews in the same batch see its effect. */
  remember(id: string, tool: FileTool, path: string, input: unknown): void {
    const list = this.overlay.get(path) ?? [];
    list.push({ id, tool, input: structuredClone(input) });
    this.overlay.set(path, list);
  }

  /** The call executed (or will never execute): drop it from the overlay. */
  forget(id: string): void {
    for (const [path, list] of this.overlay) {
      const rest = list.filter((call) => call.id !== id);
      if (rest.length === 0) this.overlay.delete(path);
      else if (rest.length !== list.length) this.overlay.set(path, rest);
    }
  }

  clear(): void {
    this.overlay.clear();
  }

  get overlaySize(): number {
    let n = 0;
    for (const list of this.overlay.values()) n += list.length;
    return n;
  }

  // -- internals ----------------------------------------------------------------------------------------

  /** Lets Pi resolve the path exactly as the real call will, then stops before reading anything. */
  private async resolveEditPath(input: unknown): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    let captured: string | undefined;
    const tool = this.editTool({
      access: async (absolutePath) => {
        captured = absolutePath;
        throw SENTINEL;
      },
      readFile: async () => {
        throw SENTINEL;
      },
      writeFile: async () => {
        throw SENTINEL;
      },
    });
    try {
      await tool.execute("pia-dry-run", input as never);
    } catch (error) {
      if (captured !== undefined) return { ok: true, path: captured };
      return { ok: false, error: errorText(error) };
    }
    return { ok: false, error: "Edit dry-run did not resolve the file path" };
  }

  /**
   * Runs the edit tool against `base` (null: the file does not exist, so Pi's own access check reports it).
   * Returns the content it would write.
   */
  private async runEdit(
    input: unknown,
    base: Buffer | null,
    expectedPath?: string,
  ): Promise<{ ok: true; path: string; after: string } | { ok: false; error: string }> {
    let written: { path: string; content: string } | undefined;
    const tool = this.editTool({
      access: async (absolutePath) => {
        if (base === null) await this.fs.access(absolutePath);
      },
      readFile: async (absolutePath) => {
        if (base !== null) return base;
        const real = await this.fs.read(absolutePath);
        if (real === null)
          throw Object.assign(new Error(`ENOENT: no such file, open '${absolutePath}'`), { code: "ENOENT" });
        return real;
      },
      writeFile: async (absolutePath, content) => {
        written = { path: absolutePath, content };
      },
    });
    try {
      await tool.execute("pia-dry-run", structuredClone(input) as never);
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
    if (!written) return { ok: false, error: "Edit dry-run produced no content" };
    if (expectedPath !== undefined && written.path !== expectedPath) {
      return { ok: false, error: "Edit dry-run resolved a different path" };
    }
    return { ok: true, path: written.path, after: written.content };
  }

  private async runWrite(
    input: unknown,
  ): Promise<{ ok: true; path: string; content: string } | { ok: false; error: string }> {
    const factory = this.writeFactory;
    if (!factory) return { ok: false, error: "Write dry-run is not available" };
    let written: { path: string; content: string } | undefined;
    const tool = asTool(
      factory(this.cwd, {
        operations: {
          mkdir: async () => {},
          writeFile: async (absolutePath, content) => {
            written = { path: absolutePath, content };
          },
        },
      }),
    );
    if (!tool) return { ok: false, error: "Write dry-run is not available" };
    try {
      await tool.execute("pia-dry-run", structuredClone(input) as never);
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
    if (!written) return { ok: false, error: "Write dry-run produced no content" };
    return { ok: true, path: written.path, content: written.content };
  }

  private editTool(operations: EditOperationsLike): DryRunTool {
    const tool = this.editFactory ? asTool(this.editFactory(this.cwd, { operations })) : undefined;
    if (!tool) throw new Error("Edit dry-run is not available");
    return tool;
  }
}
