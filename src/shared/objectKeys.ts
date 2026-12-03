// Keys that reach an object's prototype when used as a property name (security audit 2026-12-03, B-6): writing
// `o["__proto__"] = v` sets `o`'s prototype, and `o["__proto__"]["env"] = v` sets `env` on Object.prototype for every
// object in the process. Names that come from a webview, a file or a model are checked with `isUnsafeKey` before they
// become a property name, and looked up with `Object.hasOwn`.

const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isUnsafeKey(key: string | number): boolean {
  return typeof key === "string" && UNSAFE_KEYS.has(key);
}

/** True when `value` (parsed JSON) holds an unsafe key at any depth. */
export function hasUnsafeKey(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some((item) => hasUnsafeKey(item, depth + 1));
  if (typeof value !== "object" || value === null) return false;
  return Object.keys(value).some(
    (key) => isUnsafeKey(key) || hasUnsafeKey((value as Record<string, unknown>)[key], depth + 1),
  );
}

/** `o[key]` when `o` has it as its own property, else undefined (never something inherited). */
export function ownValue(o: object, key: string | number): unknown {
  return Object.hasOwn(o, key) ? (o as Record<string | number, unknown>)[key] : undefined;
}

/** Sets `o[key]` as an own property, without calling a setter `key` may have up the prototype chain. */
export function setOwn(o: object, key: string | number, value: unknown): void {
  Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
}
