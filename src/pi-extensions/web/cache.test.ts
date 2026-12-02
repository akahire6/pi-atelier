import { describe, expect, it } from "vitest";
import { LruCache } from "./cache";

describe("LruCache", () => {
  it("evicts the least recently used entry", () => {
    const cache = new LruCache<number>(2, 1000, () => 0);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBe(1); // a is now the most recent
    cache.set("c", 3);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
    expect(cache.size).toBe(2);
  });

  it("expires entries after the TTL", () => {
    let now = 0;
    const cache = new LruCache<string>(5, 100, () => now);
    cache.set("k", "v");
    now = 99;
    expect(cache.get("k")).toBe("v");
    now = 100;
    expect(cache.get("k")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("refreshes the TTL on set", () => {
    let now = 0;
    const cache = new LruCache<string>(5, 100, () => now);
    cache.set("k", "v1");
    now = 90;
    cache.set("k", "v2");
    now = 150;
    expect(cache.get("k")).toBe("v2");
  });
});
