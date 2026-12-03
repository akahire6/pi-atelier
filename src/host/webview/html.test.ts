import { DEFAULT_UI_CONFIG, INIT_ELEMENT_ID, type InitPayload } from "@shared/protocol/messages";
import { UI_SCHEMA } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import {
  buildCsp,
  buildErrorHtml,
  buildWebviewHtml,
  escapeHtml,
  isSafeAssetPath,
  parseViteManifest,
  resolveEntryAssets,
  safeLang,
} from "./html";

const CSP_SOURCE = "https://file+.vscode-resource.vscode-cdn.net";
const NONCE = "0123456789abcdef0123456789abcdef";

function init(overrides: Partial<InitPayload> = {}): InitPayload {
  return {
    schema: UI_SCHEMA,
    view: "chat",
    location: "sidebar",
    locale: "ja",
    l10n: null,
    config: DEFAULT_UI_CONFIG,
    theme: "dark",
    platform: "mac",
    productName: "Pi Atelier",
    extensionVersion: "0.1.0",
    ...overrides,
  };
}

// The manifest Vite emits for this repository (dist/webview/.vite/manifest.json), plus CSS.
const MANIFEST_TEXT = JSON.stringify({
  "_jsx-runtime-DjgRkIIQ.js": { file: "chunks/jsx-runtime-DjgRkIIQ.js", name: "jsx-runtime", css: ["assets/ui-1.css"] },
  "_shared-AAA.js": {
    file: "chunks/shared-AAA.js",
    imports: ["_jsx-runtime-DjgRkIIQ.js"],
    css: ["assets/shared-2.css"],
  },
  "src/webview/chat/main.tsx": {
    file: "chat.js",
    name: "chat",
    src: "src/webview/chat/main.tsx",
    isEntry: true,
    imports: ["_jsx-runtime-DjgRkIIQ.js", "_shared-AAA.js"],
    css: ["assets/chat-3.css"],
  },
  "src/webview/settings/main.tsx": {
    file: "settings.js",
    name: "settings",
    src: "src/webview/settings/main.tsx",
    isEntry: true,
    imports: ["_jsx-runtime-DjgRkIIQ.js"],
  },
});

const assetUri = (p: string) => `${CSP_SOURCE}/ext/dist/webview/${p}`;

function chatAssets() {
  const manifest = parseViteManifest(MANIFEST_TEXT);
  if (!manifest.ok) throw new Error(manifest.reason);
  const assets = resolveEntryAssets(manifest.value, "chat");
  if (!assets.ok) throw new Error(assets.reason);
  return assets.value;
}

/** The text inside the init element. */
function initText(html: string): string {
  const match = new RegExp(`<script type="application/json" id="${INIT_ELEMENT_ID}"[^>]*>([\\s\\S]*?)</script>`).exec(
    html,
  );
  if (!match?.[1]) throw new Error("init element not found");
  return match[1];
}

describe("buildCsp", () => {
  it("is exactly the policy of webview.md section 16", () => {
    expect(buildCsp(CSP_SOURCE, NONCE)).toBe(
      `default-src 'none'; script-src 'nonce-${NONCE}' ${CSP_SOURCE}; style-src ${CSP_SOURCE} 'unsafe-inline'; font-src ${CSP_SOURCE}; img-src ${CSP_SOURCE} data: blob:; base-uri 'none'; form-action 'none';`,
    );
  });

  it("allows no remote images, connections or eval", () => {
    const csp = buildCsp(CSP_SOURCE, NONCE);
    expect(csp).not.toMatch(/https:(?!\/\/file\+)/);
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("connect-src");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
  });
});

describe("Vite manifest", () => {
  it("resolves an entry by name with the CSS of the entry and of its static imports, once each", () => {
    expect(chatAssets()).toEqual({
      script: "chat.js",
      styles: ["assets/chat-3.css", "assets/ui-1.css", "assets/shared-2.css"],
    });
  });

  it("resolves the settings entry", () => {
    const manifest = parseViteManifest(MANIFEST_TEXT);
    if (!manifest.ok) throw new Error(manifest.reason);
    expect(resolveEntryAssets(manifest.value, "settings")).toEqual({
      ok: true,
      value: { script: "settings.js", styles: ["assets/ui-1.css"] },
    });
  });

  it("falls back to the source path when the chunk has no name", () => {
    const manifest = parseViteManifest(JSON.stringify({ "src/webview/chat/main.tsx": { file: "chat.js" } }));
    if (!manifest.ok) throw new Error(manifest.reason);
    expect(resolveEntryAssets(manifest.value, "chat")).toEqual({ ok: true, value: { script: "chat.js", styles: [] } });
  });

  it("reports a missing file, invalid JSON and a missing entry", () => {
    expect(parseViteManifest(undefined)).toEqual({ ok: false, reason: ".vite/manifest.json was not found" });
    expect(parseViteManifest("{").ok).toBe(false);
    expect(parseViteManifest("[]").ok).toBe(false);
    const empty = parseViteManifest("{}");
    if (!empty.ok) throw new Error(empty.reason);
    const result = resolveEntryAssets(empty.value, "chat");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('"chat"');
  });

  it("refuses paths that leave dist/webview", () => {
    for (const file of ["../extension.js", "/etc/passwd", "https://evil.example/x.js", "a\\b.js", "a//b.js"]) {
      const manifest = parseViteManifest(JSON.stringify({ x: { file, name: "chat", isEntry: true } }));
      if (!manifest.ok) throw new Error(manifest.reason);
      expect(resolveEntryAssets(manifest.value, "chat").ok).toBe(false);
    }
    const css = parseViteManifest(
      JSON.stringify({ x: { file: "chat.js", name: "chat", isEntry: true, css: ["../a.css"] } }),
    );
    if (!css.ok) throw new Error(css.reason);
    expect(resolveEntryAssets(css.value, "chat").ok).toBe(false);
    expect(isSafeAssetPath("chunks/a-1.js")).toBe(true);
  });

  it("ignores malformed chunks", () => {
    const manifest = parseViteManifest(
      JSON.stringify({ bad: { file: 1 }, worse: "x", css: { file: "a.js", css: [1] }, ok: { file: "ok.js" } }),
    );
    expect(manifest).toEqual({ ok: true, value: { ok: { file: "ok.js", css: [], imports: [] } } });
  });
});

describe("buildWebviewHtml", () => {
  const html = buildWebviewHtml({
    init: init(),
    assets: chatAssets(),
    cspSource: CSP_SOURCE,
    nonce: NONCE,
    assetUri,
    title: "Pi Atelier",
  });

  it("puts the CSP in a meta tag", () => {
    const csp = buildCsp(CSP_SOURCE, NONCE).replace(/'/g, "&#39;");
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${csp}">`);
  });

  it("puts the nonce on every script element", () => {
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts).toHaveLength(2);
    for (const tag of scripts) expect(tag).toContain(`nonce="${NONCE}"`);
  });

  it("loads the entry as a module and every stylesheet from the webview root", () => {
    expect(html).toContain(`<script type="module" nonce="${NONCE}" src="${assetUri("chat.js")}"></script>`);
    for (const css of ["assets/chat-3.css", "assets/ui-1.css", "assets/shared-2.css"]) {
      expect(html).toContain(`<link rel="stylesheet" href="${assetUri(css)}">`);
    }
    expect(html).toContain('<div id="root"></div>');
  });

  it("has no inline script code or event handlers", () => {
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)(?![^>]*application\/json)[^>]*>/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  it("sets the document language from the locale", () => {
    expect(html).toContain('<html lang="ja">');
    expect(safeLang('en"><script>')).toBe("en");
    expect(safeLang("zh-cn")).toBe("zh-cn");
  });

  it("embeds the init payload so that it cannot break out of its element", () => {
    const ls = String.fromCharCode(0x2028);
    const ps = String.fromCharCode(0x2029);
    const nasty = `</script><script>alert(1)</script><!-- & ${ls}${ps}`;
    const payload = init({ productName: nasty, l10n: { "</script>": nasty } });
    const page = buildWebviewHtml({
      init: payload,
      assets: chatAssets(),
      cspSource: CSP_SOURCE,
      nonce: NONCE,
      assetUri,
      title: "Pi Atelier",
    });
    const text = initText(page);
    expect(text).not.toMatch(/[<>&]/);
    expect(text).not.toContain(ls);
    expect(text).not.toContain(ps);
    expect(page.match(/<\/script>/g)).toHaveLength(2);
    expect(JSON.parse(text)).toEqual(payload);
  });

  it("escapes asset URLs and the title", () => {
    const page = buildWebviewHtml({
      init: init(),
      assets: { script: "chat.js", styles: [] },
      cspSource: CSP_SOURCE,
      nonce: NONCE,
      assetUri: (p) => `x"><script>${p}`,
      title: "<b>",
    });
    expect(page).toContain('src="x&quot;&gt;&lt;script&gt;chat.js"');
    expect(page).toContain("<title>&lt;b&gt;</title>");
  });
});

describe("buildErrorHtml", () => {
  it("is a static page that tells the developer what to run", () => {
    const page = buildErrorHtml({
      cspSource: CSP_SOURCE,
      lang: "en",
      title: "The Pi Atelier webview has not been built",
      message: "Build it:",
      command: "npm run build:webview",
      detail: ".vite/manifest.json was not found <here>",
    });
    expect(page).not.toContain("<script");
    expect(page).toContain("npm run build:webview");
    expect(page).toContain("&lt;here&gt;");
    expect(page).toContain(`content="default-src &#39;none&#39;; style-src ${CSP_SOURCE} &#39;unsafe-inline&#39;;"`);
  });
});

describe("escapeHtml", () => {
  it("escapes the five special characters", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });
});
