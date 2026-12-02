// Single source of truth for names that appear in command ids, setting keys and the bridge protocol.
// The Marketplace publisher is deliberately absent: read it at runtime from `context.extension.id`.

/** npm / Marketplace extension name. */
export const EXTENSION_NAME = "pi-atelier";
/** Human-readable product name. */
export const PRODUCT_NAME = "Pi Atelier";
/** Prefix for command ids, view ids, context keys and configuration (`piAtelier.*`). */
export const NS = "piAtelier";
/** Short prefix used by the bridge protocol (`/pia` command, `pia` status key, `[pia1]` dialog marker). */
export const BRIDGE_PREFIX = "pia";
/** URI scheme for the virtual documents shown in native diff editors. */
export const DIFF_SCHEME = "pia-diff";
