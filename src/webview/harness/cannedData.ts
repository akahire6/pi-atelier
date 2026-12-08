// Canned replies of the mock host: deferred bodies, generated images, mention results, models.

import { LOCAL_MODEL } from "@shared/protocol/fixtures";
import type { MentionItemVM, ModelOptionVM, ResultBlock } from "@shared/protocol/viewmodel";

/** A deferred body: about `bytes` bytes of numbered sample lines (so "Load 14 KB" loads roughly that much). */
export function sampleBody(key: string, bytes = 4096): ResultBlock[] {
  const lines: string[] = [`// harness sample for ${key}`];
  let size = lines[0]?.length ?? 0;
  for (let i = 1; size < bytes; i++) {
    const line = `${String(i).padStart(4, " ")}  export const value${i} = compute(${i}); // sample line for scrolling and wrapping tests`;
    lines.push(line);
    size += line.length + 1;
  }
  return [{ t: "text", text: lines.join("\n") }];
}

/** A PNG with a gradient and a label, as base64, drawn on a canvas. */
export function samplePng(label: string, width = 320, height = 180): { mime: string; dataBase64: string } {
  const w = Math.max(16, Math.min(width, 640));
  const h = Math.max(16, Math.min(height, 360));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const gradient = ctx.createLinearGradient(0, 0, w, h);
    gradient.addColorStop(0, "#2472c8");
    gradient.addColorStop(1, "#bc3fbc");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#ffffff";
    ctx.font = `${Math.round(h / 8)}px sans-serif`;
    ctx.fillText(label, 12, h / 2);
  }
  const dataUrl = canvas.toDataURL("image/png");
  return { mime: "image/png", dataBase64: dataUrl.slice(dataUrl.indexOf(",") + 1) };
}

const FILES = [
  "src/auth.ts",
  "src/auth.test.ts",
  "src/api.ts",
  "src/cache.ts",
  "src/session.ts",
  "src/payment/checkout.ts",
  "src/payment/refund.ts",
  "docs/architecture.png",
  "README.md",
  "package.json",
];

export function mentionItems(query: string, limit = 20): MentionItemVM[] {
  const q = query.toLowerCase();
  // Like the host: special items have no label (the popup names them in the user's language) and match keywords.
  const special: (MentionItemVM & { keywords: string[] })[] = [
    { kind: "selection", label: "", detail: "src/auth.ts:38-44", keywords: ["selection", "選択"] },
    { kind: "diagnostics", label: "", detail: "src/auth.ts (2)", keywords: ["problems", "errors", "問題", "エラー"] },
    { kind: "terminal", label: "", detail: "zsh", keywords: ["terminal", "ターミナル"] },
  ];
  const files: MentionItemVM[] = FILES.map((path) => ({
    kind: "file",
    label: path.split("/").pop() ?? path,
    detail: path,
    path,
  }));
  const folders: MentionItemVM[] = ["src", "src/payment", "docs"].map((path) => ({
    kind: "folder",
    label: path.split("/").pop() ?? path,
    detail: path,
    path,
  }));
  const specials = special
    .filter((item) => !q || item.keywords.some((word) => word.startsWith(q)))
    .map(({ keywords: _keywords, ...item }) => item);
  const others = [...files, ...folders].filter(
    (item) => !q || item.label.toLowerCase().includes(q) || item.detail?.toLowerCase().includes(q),
  );
  return [...specials, ...others].slice(0, limit);
}

export const MODEL_OPTIONS: ModelOptionVM[] = [
  {
    provider: LOCAL_MODEL.provider,
    id: LOCAL_MODEL.id,
    name: LOCAL_MODEL.name ?? LOCAL_MODEL.id,
    contextWindow: LOCAL_MODEL.contextWindow ?? 32_768,
    vision: false,
    reasoning: true,
    local: true,
    current: true,
  },
  {
    provider: "local",
    id: "gemma-3-27b",
    name: "Gemma 3 27B (local)",
    contextWindow: 131_072,
    vision: true,
    reasoning: false,
    local: true,
    current: false,
  },
  {
    provider: "ollama",
    id: "gpt-oss:20b",
    name: "gpt-oss 20B",
    contextWindow: 131_072,
    vision: false,
    reasoning: true,
    local: true,
    current: false,
  },
];

/** A long Markdown answer for the synthetic stream: prose, a list, a fence, a table, Japanese. */
export const STREAM_TEXT = `## Streaming sample

The token refresh path has three steps. First the cached token is read; when it is close to expiry the client calls \`refresh()\` and **awaits** it before retrying the request.

1. Read the cached token with \`getToken()\`.
2. If it expires within 30 seconds, call \`refresh()\`.
3. Store the new token with \`cache.set(t)\` and continue.

\`\`\`ts
export async function refreshToken(): Promise<string> {
  const cached = getToken();
  if (!isExpiring(cached)) return cached;
  const t = await refresh();
  cache.set(t);
  return t;
}
\`\`\`

| Step | Before | After |
|---|---|---|
| read | \`getToken()\` | \`getToken()\` |
| refresh | — | \`await refresh()\` |

**注意：**呼び出し側も\`await\`が必要です。トークンの有効期限が近い場合は、先に更新してからリクエストを再送します。

`;
