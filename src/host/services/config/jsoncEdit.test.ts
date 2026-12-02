import { describe, expect, it } from "vitest";
import {
  applyJsonEdits,
  buildProposal,
  ConfigEditError,
  detectFormatting,
  parseConfigText,
  sha256,
  stripJsonCommentsLikePi,
} from "./jsoncEdit";

const MODELS_WITH_COMMENTS = `{
    // Local servers. Do not remove: the GPU box tunnel lives on 8002.
    "providers": {
        "local": {
            "baseUrl": "http://127.0.0.1:8002/v1", // ssh -L 8002:localhost:8080 gpu
            "api": "openai-completions",
            "apiKey": "none",
            "models": [
                { "id": "qwen3-coder", "contextWindow": 65536 }, // tuned by hand
            ],
        },
    },
}
`;

describe("parseConfigText", () => {
  it("accepts // comments and trailing commas in models.json, like Pi", () => {
    const parsed = parseConfigText(MODELS_WITH_COMMENTS, "jsonc");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(Object.keys(parsed.value)).toEqual(["providers"]);
  });

  it("refuses block comments in models.json (Pi does not strip them)", () => {
    const parsed = parseConfigText('{\n  /* no */\n  "providers": {}\n}\n', "jsonc");
    expect(parsed).toEqual({ ok: false, error: expect.objectContaining({ code: "block-comment", line: 2 }) });
  });

  it("keeps `//` inside strings", () => {
    const parsed = parseConfigText('{ "baseUrl": "http://x//y" }', "jsonc");
    expect(parsed.ok && parsed.value.baseUrl).toBe("http://x//y");
    expect(stripJsonCommentsLikePi('{"a":"//b", // c\n}')).toBe('{"a":"//b" \n}');
  });

  it("treats settings.json and mcp.json as strict JSON", () => {
    expect(parseConfigText('{ "a": 1, }', "json")).toMatchObject({ ok: false, error: { code: "syntax" } });
    expect(parseConfigText('{ // c\n "a": 1 }', "json")).toMatchObject({
      ok: false,
      error: { code: "comments-not-allowed" },
    });
    expect(parseConfigText('{ "a": 1 }', "json")).toEqual({ ok: true, value: { a: 1 } });
  });

  it("requires an object and treats an empty text as a new file", () => {
    expect(parseConfigText("[1]", "json")).toMatchObject({ ok: false, error: { code: "not-object" } });
    expect(parseConfigText("", "jsonc")).toEqual({ ok: true, value: {} });
    expect(parseConfigText("﻿{}", "json")).toEqual({ ok: true, value: {} });
  });
});

describe("detectFormatting", () => {
  it("detects indentation, line endings and the final newline", () => {
    expect(detectFormatting(MODELS_WITH_COMMENTS)).toMatchObject({ indent: "    ", eol: "\n", finalNewline: true });
    expect(detectFormatting('{\r\n\t"a": 1\r\n}')).toMatchObject({ indent: "\t", eol: "\r\n", finalNewline: false });
    expect(detectFormatting('{"a":1}')).toMatchObject({ indent: "  ", eol: "\n" });
    expect(detectFormatting("")).toMatchObject({ indent: "  ", eol: "\n", finalNewline: true });
  });
});

describe("applyJsonEdits (golden)", () => {
  it("adds a provider without touching comments or other lines", () => {
    const after = applyJsonEdits(
      MODELS_WITH_COMMENTS,
      [{ path: ["providers", "llamacpp-8080"], value: { baseUrl: "http://127.0.0.1:8080/v1", models: [{ id: "m" }] } }],
      "jsonc",
    );
    expect(after).toBe(`{
    // Local servers. Do not remove: the GPU box tunnel lives on 8002.
    "providers": {
        "local": {
            "baseUrl": "http://127.0.0.1:8002/v1", // ssh -L 8002:localhost:8080 gpu
            "api": "openai-completions",
            "apiKey": "none",
            "models": [
                { "id": "qwen3-coder", "contextWindow": 65536 }, // tuned by hand
            ],
        },
        "llamacpp-8080": {
            "baseUrl": "http://127.0.0.1:8080/v1",
            "models": [
                {
                    "id": "m"
                }
            ]
        },
    },
}
`);
  });

  it("appends to an array and keeps the single-line element and its comment", () => {
    const after = applyJsonEdits(
      MODELS_WITH_COMMENTS,
      [{ path: ["providers", "local", "models", -1], value: { id: "gemma", contextWindow: 8192 } }],
      "jsonc",
    );
    expect(after).toContain('                { "id": "qwen3-coder", "contextWindow": 65536 }, // tuned by hand\n');
    expect(after).toContain(`                {
                    "id": "gemma",
                    "contextWindow": 8192
                },
            ],`);
  });

  it("adds a comma before a trailing line comment instead of after it", () => {
    const text = '{\n  "a": 1 // one\n}\n';
    expect(applyJsonEdits(text, [{ path: ["b"], value: 2 }], "jsonc")).toBe('{\n  "a": 1, // one\n  "b": 2\n}\n');
  });

  it("replaces a scalar in place", () => {
    const after = applyJsonEdits(
      MODELS_WITH_COMMENTS,
      [{ path: ["providers", "local", "models", 0, "contextWindow"], value: 32768 }],
      "jsonc",
    );
    expect(after).toBe(MODELS_WITH_COMMENTS.replace("65536", "32768"));
  });

  it("creates missing parents inside an existing object", () => {
    const text = '{\n  "defaultProvider": "local",\n  "compaction": {\n    "enabled": true\n  }\n}\n';
    const after = applyJsonEdits(
      text,
      [
        {
          path: ["compaction", "modelOverrides", "llamacpp-8080/qwen"],
          value: { reserveTokens: 2048, keepRecentTokens: 2150 },
        },
      ],
      "json",
    );
    expect(after).toBe(`{
  "defaultProvider": "local",
  "compaction": {
    "enabled": true,
    "modelOverrides": {
      "llamacpp-8080/qwen": {
        "reserveTokens": 2048,
        "keepRecentTokens": 2150
      }
    }
  }
}
`);
  });

  it("keeps CRLF, tabs, a BOM and a missing final newline", () => {
    const text = '﻿{\r\n\t"a": 1\r\n}';
    expect(applyJsonEdits(text, [{ path: ["b"], value: [1] }], "json")).toBe(
      '﻿{\r\n\t"a": 1,\r\n\t"b": [\r\n\t\t1\r\n\t]\r\n}',
    );
  });

  it("writes a new file with two-space indentation and a final newline", () => {
    expect(applyJsonEdits("", [{ path: ["providers", "x"], value: { apiKey: "none" } }], "jsonc")).toBe(
      '{\n  "providers": {\n    "x": {\n      "apiKey": "none"\n    }\n  }\n}\n',
    );
  });

  it("falls back to jsonc-parser for single-line and empty containers", () => {
    expect(applyJsonEdits('{"a":1}', [{ path: ["b"], value: 2 }], "json")).toBe('{\n  "a": 1,\n  "b": 2\n}');
    expect(applyJsonEdits('{\n  "p": {}\n}\n', [{ path: ["p", "x"], value: 1 }], "json")).toBe(
      '{\n  "p": {\n    "x": 1\n  }\n}\n',
    );
  });

  it("removes a property and an array element", () => {
    const text = '{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ],\n  "c": 3\n}\n';
    expect(applyJsonEdits(text, [{ path: ["a"], value: undefined }], "json")).toBe(
      '{\n  "b": [\n    1,\n    2\n  ],\n  "c": 3\n}\n',
    );
    expect(applyJsonEdits(text, [{ path: ["b", 0], value: undefined }], "json")).toBe(
      '{\n  "a": 1,\n  "b": [\n    2\n  ],\n  "c": 3\n}\n',
    );
    expect(applyJsonEdits(text, [{ path: ["missing"], value: undefined }], "json")).toBe(text);
  });

  it("never emits block comments and refuses files that have them", () => {
    expect(() => applyJsonEdits("{ /* x */ }", [{ path: ["a"], value: 1 }], "jsonc")).toThrow(ConfigEditError);
    const after = applyJsonEdits(MODELS_WITH_COMMENTS, [{ path: ["x"], value: "/* not a comment */" }], "jsonc");
    expect(parseConfigText(after, "jsonc").ok).toBe(true);
  });

  it("applies several edits in order", () => {
    const after = applyJsonEdits(
      '{\n  "a": {\n    "b": 1\n  }\n}\n',
      [
        { path: ["a", "c"], value: 2 },
        { path: ["a", "b"], value: undefined },
        { path: ["d"], value: true },
      ],
      "json",
    );
    expect(JSON.parse(after)).toEqual({ a: { c: 2 }, d: true });
  });
});

describe("buildProposal", () => {
  it("hashes the base text and marks new files", () => {
    const proposal = buildProposal({
      target: { kind: "models.json", path: "/a/models.json", scope: "user", exists: false },
      kind: "add-provider",
      before: "",
      after: "{}\n",
      summary: [{ code: "provider-added", params: { providerId: "x" } }],
      followUp: ["refresh-models"],
      now: 5,
    });
    expect(proposal).toMatchObject({
      baseHash: null,
      affectsCli: true,
      createdAt: 5,
      followUp: ["refresh-models"],
      summary: [{ code: "file-created" }, { code: "provider-added" }],
    });
    const existing = buildProposal({
      target: { kind: "models.json", path: "/a/models.json", scope: "user", exists: true },
      kind: "add-provider",
      before: "{}",
      after: "{}",
      summary: [],
    });
    expect(existing.baseHash).toBe(sha256("{}"));
  });
});
