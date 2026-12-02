// Lazily fetched content: deferred bodies (`body.get`) and images (`image.get`), cached in an LRU.
//
// Entries that a mounted component is subscribed to are never evicted. Images are exposed as `blob:` URLs
// (allowed by the CSP's img-src) and revoked when evicted. Everything is dropped when the session changes.

import type { Intent, IntentReply } from "@shared/protocol/intents";
import type { BodyKey, ImageId, ResultBlock } from "@shared/protocol/viewmodel";
import { isRequestError, type RequestErrorCode } from "./requests";

export type ResourceState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error"; code: RequestErrorCode };

export interface ImageValue {
  url: string;
  mime: string;
}

interface Entry<T> {
  state: ResourceState<T>;
  listeners: Set<() => void>;
  size: number;
}

const IDLE: ResourceState<never> = { status: "idle" };
const LOADING: ResourceState<never> = { status: "loading" };

export interface LruOptions<T> {
  maxEntries: number;
  /** Sum of entry sizes (bytes or characters) to keep. */
  maxSize: number;
  load(key: string): Promise<{ value: T; size: number }>;
  onEvict?(value: T): void;
}

export class LruResource<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private totalSize = 0;
  private generation = 0;

  constructor(private readonly options: LruOptions<T>) {}

  get(key: string): ResourceState<T> {
    return this.entries.get(key)?.state ?? IDLE;
  }

  subscribe(key: string, listener: () => void): () => void {
    const entry = this.entry(key);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  /** Starts loading `key` unless it is loading or loaded. An entry in error is retried. */
  ensure(key: string): void {
    const entry = this.entry(key);
    if (entry.state.status === "loading" || entry.state.status === "ready") {
      this.touch(key, entry);
      return;
    }
    this.setState(entry, LOADING);
    const generation = this.generation;
    this.options.load(key).then(
      ({ value, size }) => {
        if (generation !== this.generation) {
          this.options.onEvict?.(value);
          return;
        }
        entry.size = size;
        this.totalSize += size;
        this.setState(entry, { status: "ready", value });
        this.touch(key, entry);
        this.evict();
      },
      (error: unknown) => {
        if (generation !== this.generation) return;
        this.setState(entry, { status: "error", code: isRequestError(error) ? error.code : "failed" });
      },
    );
  }

  /** Drops everything (session change). Subscribed components see `idle` and load again if still mounted. */
  clear(): void {
    this.generation++;
    this.totalSize = 0;
    for (const [key, entry] of this.entries) {
      if (entry.state.status === "ready") this.options.onEvict?.(entry.state.value);
      entry.size = 0;
      // Keep entries that components still subscribe to, so their subscriptions stay valid.
      if (entry.listeners.size === 0) this.entries.delete(key);
      this.setState(entry, IDLE);
    }
  }

  private entry(key: string): Entry<T> {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { state: IDLE, listeners: new Set(), size: 0 };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private touch(key: string, entry: Entry<T>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private setState(entry: Entry<T>, state: ResourceState<T>): void {
    entry.state = state;
    for (const listener of [...entry.listeners]) listener();
  }

  private evict(): void {
    const { maxEntries, maxSize } = this.options;
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= maxEntries && this.totalSize <= maxSize) return;
      if (entry.listeners.size > 0 || entry.state.status === "loading") continue;
      if (entry.state.status === "ready") this.options.onEvict?.(entry.state.value);
      this.totalSize -= entry.size;
      this.entries.delete(key);
    }
  }
}

function base64ToBlob(base64: string, mime: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function blocksSize(blocks: readonly ResultBlock[]): number {
  let size = 0;
  for (const block of blocks) size += block.t === "text" ? block.text.length : 256;
  return size;
}

type Requester = <I extends Intent>(intent: I) => Promise<IntentReply<I["kind"]>>;

export interface ResourceCache {
  readonly bodies: LruResource<ResultBlock[]>;
  readonly images: LruResource<ImageValue>;
  clear(): void;
}

export function createResourceCache(request: Requester): ResourceCache {
  const bodies = new LruResource<ResultBlock[]>({
    maxEntries: 200,
    maxSize: 8 * 1024 * 1024,
    load: async (key: BodyKey) => {
      const reply = await request({ kind: "body.get", key });
      return { value: reply.blocks, size: blocksSize(reply.blocks) };
    },
  });
  const images = new LruResource<ImageValue>({
    maxEntries: 60,
    maxSize: 64 * 1024 * 1024,
    load: async (id: ImageId) => {
      const reply = await request({ kind: "image.get", id });
      const blob = base64ToBlob(reply.dataBase64, reply.mime);
      return { value: { url: URL.createObjectURL(blob), mime: reply.mime }, size: blob.size };
    },
    onEvict: (value) => URL.revokeObjectURL(value.url),
  });
  return {
    bodies,
    images,
    clear() {
      bodies.clear();
      images.clear();
    },
  };
}
