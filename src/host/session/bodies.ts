// Content the host keeps back from the view model: large tool results, long arguments, system prompts and
// image bytes. The snapshot carries a `BodyRef` / `ImageRef`; the webview fetches the content with
// `body.get` / `image.get` when it needs it. Deferral is never truncation: the full content stays here.
//
// Keys are derived from the content, so building the same transcript again (a reload after navigation, a restart,
// a rewind) finds the entries it made before instead of adding copies. A full rebuild is a generation: what the
// new transcript does not keep again is dropped once it is built (`beginRebuild` / `endRebuild`), so content of
// branches and sessions no longer shown does not stay in memory until the chat is closed.

import { createHash } from "node:crypto";
import { utf8Bytes } from "@shared/protocol/bridge";
import { isImageContent, isTextContent } from "@shared/protocol/pi-rpc";
import { type BodyRef, type DeferredRef, type ImageRef, type ResultBlock, UI_LIMITS } from "@shared/protocol/viewmodel";

/** Upper bound for image bytes kept in memory (base64 characters). Oldest images are dropped first. */
const IMAGE_BUDGET_CHARS = 256 * 1024 * 1024;

/** A short, collision-safe fingerprint of a text. */
export function contentKey(text: string): string {
  return createHash("sha256").update(text).digest("base64url").slice(0, 32);
}

export class BodyStore {
  private readonly bodies = new Map<string, { blocks: ResultBlock[]; generation: number }>();
  private readonly images = new Map<string, { mime: string; data: string; generation: number }>();
  private imageChars = 0;
  private generation = 0;

  constructor(private readonly prefix = "") {}

  /** Number of bodies and images held (tests, diagnostics). */
  get size(): { bodies: number; images: number } {
    return { bodies: this.bodies.size, images: this.images.size };
  }

  /** Inline when small, deferred otherwise. */
  body(blocks: ResultBlock[]): BodyRef {
    const bytes = blocksBytes(blocks);
    if (bytes <= UI_LIMITS.inlineBodyBytes) return { inline: blocks };
    return { deferred: this.keep(blocks, bytes) };
  }

  textBody(text: string): BodyRef {
    return this.body([{ t: "text", text }]);
  }

  /** Always deferred (full tool arguments, the system prompt). */
  defer(text: string): DeferredRef {
    return this.keep([{ t: "text", text }], utf8Bytes(text));
  }

  get(key: string): ResultBlock[] | undefined {
    return this.bodies.get(key)?.blocks;
  }

  /** Stores base64 image data and returns the handle that goes into the view model. */
  image(data: string, mime: string, name?: string): ImageRef {
    const id = `${this.prefix}img-${contentKey(`${mime}\n${data}`)}`;
    const known = this.images.get(id);
    if (known) {
      // Used again: it moves to the end of the eviction order.
      this.images.delete(id);
      this.images.set(id, { ...known, generation: this.generation });
    } else {
      this.images.set(id, { mime, data, generation: this.generation });
      this.imageChars += data.length;
      while (this.imageChars > IMAGE_BUDGET_CHARS && this.images.size > 1) {
        const oldest = this.images.keys().next().value;
        if (oldest === undefined || oldest === id) break;
        this.imageChars -= this.images.get(oldest)?.data.length ?? 0;
        this.images.delete(oldest);
      }
    }
    const ref: ImageRef = { id, mime, bytes: base64Bytes(data) };
    if (name !== undefined) ref.name = name;
    return ref;
  }

  getImage(id: string): { mime: string; dataBase64: string } | undefined {
    const image = this.images.get(id);
    return image ? { mime: image.mime, dataBase64: image.data } : undefined;
  }

  /** Pi content blocks (text, image, anything else) to result blocks. Image data stays in this store. */
  contentBlocks(content: unknown): ResultBlock[] {
    if (typeof content === "string") return content === "" ? [] : [{ t: "text", text: content }];
    if (!Array.isArray(content)) return [];
    const out: ResultBlock[] = [];
    for (const block of content) {
      if (isTextContent(block)) out.push({ t: "text", text: block.text });
      else if (isImageContent(block)) out.push({ t: "image", image: this.image(block.data, block.mimeType) });
      else if (isResourceLink(block)) {
        const resource: ResultBlock = { t: "resource", uri: block.uri };
        if (typeof block.mimeType === "string") resource.mime = block.mimeType;
        const title = typeof block.title === "string" ? block.title : typeof block.name === "string" ? block.name : "";
        if (title !== "") resource.title = title;
        out.push(resource);
      } else out.push({ t: "json", value: block });
    }
    return out;
  }

  /** A full rebuild of the transcript starts: what it keeps from now on belongs to the new generation. */
  beginRebuild(): void {
    this.generation += 1;
  }

  /**
   * The rebuild is in place: drops every body and image it did not keep again, except the images `inUse` names
   * (those of the queue and the tray, which outlive a rebuild).
   */
  endRebuild(inUse: Iterable<string> = []): void {
    const keep = new Set(inUse);
    for (const [key, entry] of this.bodies) {
      if (entry.generation < this.generation) this.bodies.delete(key);
    }
    for (const [id, entry] of this.images) {
      if (entry.generation >= this.generation || keep.has(id)) continue;
      this.images.delete(id);
      this.imageChars -= entry.data.length;
    }
  }

  clear(): void {
    this.bodies.clear();
    this.images.clear();
    this.imageChars = 0;
  }

  private keep(blocks: ResultBlock[], bytes: number): DeferredRef {
    const key = `${this.prefix}body-${contentKey(safeJson(blocks))}`;
    const known = this.bodies.get(key);
    if (known) known.generation = this.generation;
    else this.bodies.set(key, { blocks, generation: this.generation });
    return { key, bytes };
  }
}

function isResourceLink(
  block: unknown,
): block is { type: string; uri: string; mimeType?: unknown; title?: unknown; name?: unknown } {
  if (block === null || typeof block !== "object") return false;
  const record = block as Record<string, unknown>;
  return (record.type === "resource_link" || record.type === "resource") && typeof record.uri === "string";
}

export function blocksBytes(blocks: readonly ResultBlock[]): number {
  let bytes = 0;
  for (const block of blocks) {
    if (block.t === "text") bytes += utf8Bytes(block.text);
    else if (block.t === "json") bytes += utf8Bytes(safeJson(block.value));
    else if (block.t === "resource") bytes += utf8Bytes(block.uri) + 64;
    else bytes += 128;
  }
  return bytes;
}

/** Concatenated text of result blocks. */
export function blocksText(blocks: readonly ResultBlock[]): string {
  let out = "";
  for (const block of blocks) if (block.t === "text") out += block.text;
  return out;
}

export function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function safeJson(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space) ?? "";
  } catch {
    return String(value);
  }
}
