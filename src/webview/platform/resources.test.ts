import { describe, expect, it, vi } from "vitest";
import { RequestError } from "./requests";
import { LruResource } from "./resources";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("LruResource", () => {
  it("loads once, notifies subscribers, and reports errors by code", async () => {
    const pending = deferred<{ value: string; size: number }>();
    const load = vi.fn(() => pending.promise);
    const cache = new LruResource<string>({ maxEntries: 10, maxSize: 100, load });
    const listener = vi.fn();
    cache.subscribe("a", listener);
    cache.ensure("a");
    cache.ensure("a");
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.get("a")).toEqual({ status: "loading" });
    pending.resolve({ value: "A", size: 1 });
    await flush();
    expect(cache.get("a")).toEqual({ status: "ready", value: "A" });
    expect(listener).toHaveBeenCalledTimes(2);

    const failing = new LruResource<string>({
      maxEntries: 10,
      maxSize: 100,
      load: () => Promise.reject(new RequestError("notFound", "gone", "body.get")),
    });
    failing.ensure("b");
    await flush();
    expect(failing.get("b")).toEqual({ status: "error", code: "notFound" });
  });

  it("evicts least recently used entries that nobody is subscribed to, calling onEvict", async () => {
    const onEvict = vi.fn();
    const cache = new LruResource<string>({
      maxEntries: 2,
      maxSize: 1000,
      load: async (key) => ({ value: key.toUpperCase(), size: 1 }),
      onEvict,
    });
    const unsubscribeA = cache.subscribe("a", () => {});
    cache.ensure("a");
    cache.ensure("b");
    await flush();
    cache.ensure("c");
    await flush();
    // "a" is subscribed (on screen), so "b" goes.
    expect(cache.get("a").status).toBe("ready");
    expect(cache.get("b").status).toBe("idle");
    expect(onEvict).toHaveBeenCalledWith("B");
    unsubscribeA();
  });

  it("clear() drops values and ignores loads that finish afterwards", async () => {
    const pending = deferred<{ value: string; size: number }>();
    const onEvict = vi.fn();
    const cache = new LruResource<string>({ maxEntries: 5, maxSize: 100, load: () => pending.promise, onEvict });
    const listener = vi.fn();
    cache.subscribe("a", listener);
    cache.ensure("a");
    cache.clear();
    expect(cache.get("a")).toEqual({ status: "idle" });
    pending.resolve({ value: "late", size: 1 });
    await flush();
    expect(cache.get("a")).toEqual({ status: "idle" });
    expect(onEvict).toHaveBeenCalledWith("late");
  });
});
