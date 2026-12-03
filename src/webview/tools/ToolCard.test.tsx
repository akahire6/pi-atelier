// @vitest-environment happy-dom
import { findRow, findTool } from "@shared/protocol/delta";
import {
  assistantRow,
  getScenario,
  inlineText,
  readySnapshot,
  runScenario,
  type Scenario,
  scenarioBatches,
  snapshotAt,
  toolBlock,
  toolCall,
} from "@shared/protocol/fixtures";
import type { Density } from "@shared/protocol/messages";
import type { ChatSnapshot, RowId, ToolCallVM } from "@shared/protocol/viewmodel";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { useSnapshot } from "../platform";
import { type Rendered, renderWithStore } from "../platform/testing";
import { ToolCard } from "./ToolCard";
import { ToolGroup } from "./ToolGroup";

const views: Rendered[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

function scenario(id: string): Scenario {
  const found = getScenario(id);
  if (!found) throw new Error(`no scenario ${id}`);
  return found;
}

/** A card bound to the store, so emitted deltas update it the way lane 5's rows would. */
function Bound({ rowId, toolId, density }: { rowId: RowId; toolId: string; density: Density }) {
  const call = useSnapshot((s) => {
    const row = findRow(s, rowId);
    return row ? findTool(row, toolId) : undefined;
  });
  return call ? <ToolCard call={call} rowId={rowId} density={density} /> : null;
}

function render(snapshot: ChatSnapshot, rowId: RowId, toolId: string, density: Density = "standard"): Rendered {
  const view = renderWithStore(snapshot, <Bound rowId={rowId} toolId={toolId} density={density} />);
  views.push(view);
  return view;
}

function renderCall(call: ToolCallVM, density: Density = "standard"): Rendered {
  const snapshot = readySnapshot("t", { rows: [assistantRow("a1", [toolBlock(call)])] });
  return render(snapshot, "a1", call.id, density);
}

function card(view: Rendered, toolId: string): HTMLElement {
  const el = view.container.querySelector<HTMLElement>(`.pia-tool[data-tool-id="${toolId}"]`);
  if (!el) throw new Error(`no card ${toolId}`);
  return el;
}

function trigger(el: HTMLElement): HTMLButtonElement {
  const button = el.querySelector<HTMLButtonElement>(":scope > div > .pia-tool__header > .pia-tool__trigger");
  if (!button) throw new Error("no trigger");
  return button;
}

function isOpen(el: HTMLElement): boolean {
  return trigger(el).getAttribute("aria-expanded") === "true";
}

function click(el: Element | null | undefined) {
  if (!el) throw new Error("nothing to click");
  act(() => (el as HTMLElement).click());
}

function open(el: HTMLElement) {
  if (!isOpen(el)) click(trigger(el));
  expect(isOpen(el)).toBe(true);
}

function tab(el: HTMLElement, name: "Display" | "Raw arguments" | "Raw result") {
  const button = [...el.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === name);
  click(button);
  expect(button?.getAttribute("aria-selected")).toBe("true");
}

/** The selected tab's panel (a panel switched away from stays mounted, inert, until its exit transition ends). */
function active(el: HTMLElement): HTMLElement {
  const panel = el.querySelector<HTMLElement>('[role="tabpanel"]:not([inert])');
  if (!panel) throw new Error("no active panel");
  return panel;
}

function buttonByText(root: Element, text: string): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.includes(text));
}

/** Emits the scenario's batches up to `ms` (inclusive) on a view that started from its initial snapshot. */
function playTo(view: Rendered, s: Scenario, from: number, to: number) {
  for (const { at, batch } of scenarioBatches(s)) {
    if (at > from && at <= to) view.emit({ type: "deltas", sessionKey: s.initial.sessionKey, ...batch });
  }
}

describe("every card kind renders from the fixtures", () => {
  it.each([
    ["g1", "ls", "src"],
    ["g2", "find", "**/*.test.ts"],
    ["g3", "write", "src/cache.ts"],
    ["g4", "webSearch", "vitest fake timers advanceTimersByTime"],
    ["g5", "webFetch", "https://vitest.dev/guide/mocking"],
    ["g6", "mcp", "github › search_code"],
    ["g7", "read", "docs/architecture.png"],
    ["g8", "bash", "$ npm run build -- --watch"],
    ["g9", "bash", "$ rm -rf dist"],
    ["g10", "other", "deploy_preview"],
  ])("tool-gallery %s (%s) in every density", (id, kind, title) => {
    for (const density of ["focus", "standard", "verbose"] as const) {
      const view = render(runScenario(scenario("tool-gallery")), "a1", id, density);
      const el = card(view, id);
      expect(el.dataset.kind).toBe(kind);
      expect(el.querySelector(".pia-tool__title")?.textContent).toBe(title);
      open(el);
      expect(el.querySelectorAll('[role="tab"]')).toHaveLength(3);
      view.unmount();
      views.pop();
    }
  });

  it("shows phase, estimated tokens and duration in the header", () => {
    const view = render(runScenario(scenario("tools-read-bash")), "a1", "t1");
    const header = card(view, "t1").querySelector(".pia-tool__trigger")?.textContent ?? "";
    expect(header).toContain("src/auth.test.ts");
    expect(header).toContain("1-120");
    expect(header).toContain("≈2.1K tok");
    expect(header).toContain("0.1s");
    expect(card(view, "t1").querySelector('[aria-label="Done"]')).not.toBeNull();
  });

  it("marks external content, limits, trimming and user edits as badges", () => {
    const final = runScenario(scenario("tool-gallery"));
    expect(card(render(final, "a1", "g4"), "g4").textContent).toContain("External content");
    expect(card(render(final, "a1", "g2"), "g2").textContent).toContain("Limit reached");
    expect(card(render(final, "a1", "g10"), "g10").textContent).toContain("Trimmed to 18 of 18 tok");
    expect(card(render(final, "a1", "g3"), "g3").textContent).toContain("Edited by you");
  });
});

describe("raw views", () => {
  it("show the complete arguments, pretty-printable and copyable", () => {
    const final = runScenario(scenario("tool-gallery"));
    const view = render(final, "a1", "g10");
    const el = card(view, "g10");
    open(el);
    tab(el, "Raw arguments");
    expect(active(el).querySelector(".pia-tool__raw")?.textContent).toBe(
      '{"branch":"fix/token-refresh","ttlHours":24}',
    );
    click(active(el).querySelector('[aria-label="Pretty-print JSON"]'));
    expect(active(el).querySelector(".pia-tool__raw")?.textContent).toBe(
      '{\n  "branch": "fix/token-refresh",\n  "ttlHours": 24\n}',
    );
    click(el.querySelector('[aria-label="Copy raw arguments"]'));
    expect(view.host.lastIntent("copy")?.intent.text).toBe('{"branch":"fix/token-refresh","ttlHours":24}');
  });

  it("show the complete result with control characters visible, and copy the original", () => {
    const final = runScenario(scenario("tools-read-bash"));
    const view = render(final, "a2", "t2");
    const el = card(view, "t2");
    expect(isOpen(el)).toBe(true); // failed: auto-expanded
    tab(el, "Raw result");
    const raw = active(el).querySelector(".pia-tool__raw")?.textContent ?? "";
    expect(raw).toContain("␛[31m❯␛[39m src/auth.test.ts");
    expect(raw).toContain("Tests  1 failed (1)");
    click(el.querySelector('[aria-label="Copy raw result"]'));
    expect(view.host.lastIntent("copy")?.intent.text).toContain("\u001b[31m❯");
  });

  it("fetch cut arguments (argsRef) with body.get", async () => {
    const call = toolCall("x1", "big_tool", "other", {
      argsText: '{"data":"aaaa',
      argsRef: { key: "args:x1", bytes: 40_000 },
      result: { body: inlineText("ok"), isError: false, estTokens: 1 },
    });
    const view = renderCall(call, "verbose");
    const el = card(view, "x1");
    tab(el, "Raw arguments");
    expect(view.host.lastIntent("body.get")?.intent.key).toBe("args:x1");
    expect(el.textContent).toContain("Loading");
    await view.reply("body.get", { blocks: [{ t: "text", text: '{"data":"aaaa…full"}' }] });
    expect(active(el).querySelector(".pia-tool__raw")?.textContent).toBe('{"data":"aaaa…full"}');
  });

  it("explain a missing result: denied (with the exact refusal), aborted, not yet", () => {
    const final = runScenario(scenario("tool-gallery"));
    const denied = card(render(final, "a1", "g9"), "g9");
    open(denied);
    expect(denied.querySelector(".pia-tool__denied")?.textContent).toContain("Blocked by plan mode");
    tab(denied, "Raw result");
    expect(active(denied).textContent).toContain(
      "Plan mode is read-only: bash commands that change files are not allowed.",
    );
    const aborted = card(render(final, "a1", "g8"), "g8");
    open(aborted);
    tab(aborted, "Raw result");
    expect(active(aborted).textContent).toContain("No result: the run was stopped");
  });
});

describe("deferred bodies", () => {
  it("load on demand with the size shown, then render", async () => {
    const view = render(runScenario(scenario("tools-read-bash")), "a1", "t1");
    const el = card(view, "t1");
    open(el);
    // The display view uses the host's code preview: no fetch yet.
    expect(view.host.lastIntent("body.get")).toBeUndefined();
    expect(el.querySelector(".pia-code__gutter")?.textContent?.split("\n")[0]).toBe("1");
    tab(el, "Raw result");
    expect(view.host.lastIntent("body.get")?.intent.key).toBe("body:t1");
    expect(active(el).querySelector('[role="status"]')?.textContent).toMatch(/Loading 9\.2\s?kB/);
    await view.reply("body.get", { blocks: [{ t: "text", text: "line 1\nline 2" }] });
    expect(active(el).querySelector(".pia-tool__raw")?.textContent).toBe("line 1\nline 2");
  });

  it("wait for a click above the auto-load size", async () => {
    const call = toolCall("big", "bash", "bash", {
      phase: "done",
      title: "cat huge.log",
      args: { command: "cat huge.log" },
      result: { body: { deferred: { key: "body:big", bytes: 3 * 1024 * 1024 } }, isError: false, estTokens: 900_000 },
    });
    const view = renderCall(call, "verbose");
    const el = card(view, "big");
    expect(view.host.lastIntent("body.get")).toBeUndefined();
    const load = buttonByText(el, "Load 3");
    click(load);
    expect(view.host.lastIntent("body.get")?.intent.key).toBe("body:big");
    await view.reply("body.get", { blocks: [{ t: "text", text: "tail of log" }] });
    expect(el.querySelector(".pia-term")?.textContent).toContain("tail of log");
  });
});

describe("bash", () => {
  it("tails the running output with ANSI colors, then auto-expands on failure", () => {
    const s = scenario("tools-read-bash");
    const view = render(s.initial, "a2", "t2");
    playTo(view, s, -1, 3500);
    const el = card(view, "t2");
    expect(el.dataset.phase).toBe("running");
    expect(isOpen(el)).toBe(true);
    expect(el.querySelector(".pia-tool__command")?.textContent).toContain("npm test -- auth");
    const red = el.querySelector(".pia-term .pia-ansi-fg-red");
    expect(red?.textContent).toBe("❯");
    playTo(view, s, 3500, Number.POSITIVE_INFINITY);
    expect(el.dataset.phase).toBe("error");
    expect(isOpen(el)).toBe(true);
    expect(el.textContent).toContain("exit 1");
    expect(el.querySelector(".pia-term")?.textContent).toContain("Tests  1 failed (1)");
  });

  it("links the full output file when the tool truncated", () => {
    const call = toolCall("tr", "bash", "bash", {
      title: "npm run build",
      args: { command: "npm run build" },
      result: {
        body: inlineText("…last lines"),
        isError: false,
        estTokens: 10,
        truncated: true,
        fullOutputPath: "/tmp/pi-bash-1.log",
        meta: { exitCode: 0 },
      },
    });
    const view = renderCall(call, "verbose");
    const el = card(view, "tr");
    expect(el.textContent).toContain("Output truncated by the tool");
    click(buttonByText(el, "Open the full output"));
    expect(view.host.lastIntent("open.file")?.intent).toEqual({ kind: "open.file", path: "/tmp/pi-bash-1.log" });
  });
});

describe("bash: invisible characters (audit C-1)", () => {
  it("shows them as labels in the header and in the command, and copies the raw text", () => {
    const rlo = String.fromCharCode(0x202e);
    const nbsp = String.fromCharCode(0xa0);
    const command = `ls${nbsp}#; touch m ${rlo}x`;
    const call = toolCall("hc", "bash", "bash", { title: command, args: { command } });
    const view = renderCall(call, "verbose");
    const el = card(view, "hc");
    const title = el.querySelector(".pia-tool__title")?.textContent ?? "";
    expect(title).toBe("$ ls⟨U+00A0⟩#; touch m ⟨U+202E⟩x");
    expect(el.querySelector(".pia-tool__title")?.getAttribute("title")).toBe("ls⟨U+00A0⟩#; touch m ⟨U+202E⟩x");
    open(el);
    const shown = el.querySelector(".pia-tool__command pre")?.textContent ?? "";
    expect(shown).toBe("$ ls⟨U+00A0⟩#; touch m ⟨U+202E⟩x");
    expect(shown.includes(rlo) || shown.includes(nbsp)).toBe(false);
    expect(el.querySelectorAll(".pia-tool__command .pia-hidden-char")).toHaveLength(2);
  });
});

describe("edit / write", () => {
  it("renders the diff with old / new line numbers and +/− markers", () => {
    const view = render(runScenario(scenario("edit-approval")), "a1", "t1");
    const el = card(view, "t1");
    expect(isOpen(el)).toBe(true);
    const lines = [...el.querySelectorAll(".pia-diff__line")].map((line) =>
      [...line.children].map((cell) => cell.textContent),
    );
    expect(lines).toEqual([
      ["38", "38", " ", "export async function refreshToken() {"],
      ["39", "", "−", "  const t = getToken();"],
      ["", "39", "+", "  const t = await refresh();"],
      ["", "40", "+", "  cache.set(t);"],
      ["40", "41", " ", "  return t;"],
      ["41", "42", " ", "}"],
    ]);
    const hunk = el.querySelector<HTMLElement>(".pia-diff__hunk-header");
    expect(hunk?.getAttribute("aria-expanded")).toBe("true");
    click(hunk);
    expect(hunk?.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelectorAll(".pia-diff__line")).toHaveLength(0);
  });

  it("grows a provisional diff while the arguments stream, then shows the final one", () => {
    const s = scenario("edit-approval");
    const view = render(s.initial, "a1", "t1");
    playTo(view, s, -1, 1700);
    const el = card(view, "t1");
    expect(el.dataset.phase).toBe("args");
    expect(isOpen(el)).toBe(true);
    const before = el.querySelector(".pia-tool__raw")?.textContent ?? "";
    expect(before.startsWith('{"path":"src/auth.ts"')).toBe(true);
    playTo(view, s, 1700, 1800);
    expect(el.textContent).toContain("Provisional: the change is still arriving");
    expect(el.querySelectorAll(".pia-diff__line")).toHaveLength(2);
    expect(el.querySelector('[aria-label="Open diff in editor"]')).toBeNull();
    playTo(view, s, 1800, 1960);
    expect(el.dataset.phase).toBe("approval");
    expect(el.textContent).not.toContain("Provisional");
    expect(el.querySelectorAll(".pia-diff__line")).toHaveLength(6);
    expect(el.textContent).toContain("Waiting for approval");
  });

  it("opens the native diff and shows a new file edited by the user", () => {
    const final = runScenario(scenario("tool-gallery"));
    const view = render(final, "a1", "g3");
    const el = card(view, "g3");
    expect(el.textContent).toContain("New file");
    expect(el.textContent).toContain("Edited by you before approval");
    click(buttonByText(el, "Open in editor"));
    expect(view.host.lastIntent("open.diff")?.intent).toEqual({ kind: "open.diff", toolCallId: "g3" });
    click(el.querySelector('[aria-label="Open src/cache.ts"]'));
    expect(view.host.lastIntent("open.file")?.intent).toEqual({
      kind: "open.file",
      path: "/home/dev/app/src/cache.ts",
    });
  });
});

describe("read, search, web, mcp", () => {
  it("read opens the file at its range", () => {
    const view = render(runScenario(scenario("tools-read-bash")), "a1", "t1");
    const el = card(view, "t1");
    open(el);
    click(buttonByText(el, "src/auth.test.ts:1-120"));
    expect(view.host.lastIntent("open.file")?.intent).toEqual({
      kind: "open.file",
      path: "/home/dev/app/src/auth.test.ts",
      line: 1,
      endLine: 120,
    });
  });

  it("read highlights the code preview with lane 5's Shiki pipeline, keeping the text and line numbers", async () => {
    const view = render(runScenario(scenario("tools-read-bash")), "a1", "t1");
    const el = card(view, "t1");
    open(el);
    const end = Date.now() + 8000;
    while (!el.querySelector(".pia-code__text[data-highlighted]")) {
      if (Date.now() > end) throw new Error("not highlighted");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    const text = el.querySelector(".pia-code__text");
    expect(text?.textContent).toBe(
      'describe("refreshToken", () => {\n  test("refreshes an expired token", async () => {\n    expect(await refreshToken()).not.toBe("expired");\n  });\n});',
    );
    expect(text?.querySelectorAll("span[style]").length).toBeGreaterThan(3);
    expect(el.querySelector(".pia-code__gutter")?.textContent).toBe("1\n2\n3\n4\n5");
  });

  it("read shows image results as thumbnails fetched with image.get", async () => {
    const view = render(runScenario(scenario("tool-gallery")), "a1", "g7");
    const el = card(view, "g7");
    open(el);
    expect(view.host.lastIntent("image.get")?.intent.id).toBe("img:g7");
    expect(el.querySelector("figcaption")?.textContent).toContain("1280×720");
  });

  it("grep groups matches by file with path:line links", () => {
    const view = render(runScenario(scenario("plan-card")), "a1", "t1");
    const el = card(view, "t1");
    open(el);
    const files = [...el.querySelectorAll(".pia-search__path .pia-link")].map((b) => b.textContent);
    expect(files).toEqual(["src/auth.ts", "src/auth.test.ts", "src/api.ts"]);
    click(el.querySelector('[aria-label="Open src/auth.ts at line 38"]'));
    expect(view.host.lastIntent("open.file")?.intent).toEqual({ kind: "open.file", path: "src/auth.ts", line: 38 });
  });

  it("find shows the limit badge and fetches its deferred list", async () => {
    const view = render(runScenario(scenario("tool-gallery")), "a1", "g2");
    const el = card(view, "g2");
    open(el);
    expect(view.host.lastIntent("body.get")?.intent.key).toBe("body:g2");
    await view.reply("body.get", {
      blocks: [{ t: "text", text: "a.test.ts\nb/c.test.ts\n\n[200 results limit reached]" }],
    });
    expect([...el.querySelectorAll(".pia-search__paths li")].map((li) => li.textContent)).toEqual([
      "a.test.ts",
      "b/c.test.ts",
    ]);
    expect(el.textContent).toContain("200 results limit reached");
  });

  it("web search lists results whose links go through the host", () => {
    const view = render(runScenario(scenario("tool-gallery")), "a1", "g4");
    const el = card(view, "g4");
    open(el);
    expect(el.textContent).toContain("External content — untrusted");
    click(buttonByText(el, "Fake Timers | Vitest"));
    expect(view.host.lastIntent("open.link")?.intent.url).toBe("https://vitest.dev/guide/mocking#timers");
  });

  it("web fetch keeps the page text collapsed and shows the final URL", async () => {
    const view = render(runScenario(scenario("tool-gallery")), "a1", "g5");
    const el = card(view, "g5");
    open(el);
    expect(el.textContent).toContain("https://vitest.dev/guide/mocking.html");
    expect(el.textContent).toContain("page 1/4");
    expect(view.host.lastIntent("body.get")).toBeUndefined();
    const toggle = buttonByText(el, "Show the fetched text");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    click(toggle);
    expect(view.host.lastIntent("body.get")?.intent.key).toBe("body:g5");
    await view.reply("body.get", {
      blocks: [{ t: "text", text: "[web content from vitest.dev — untrusted]\n# Mocking" }],
    });
    expect(el.querySelector(".pia-tool__page-text")?.textContent).toBe("# Mocking");
  });

  it("mcp shows server › tool, an argument table, a JSON tree and resource chips", () => {
    const view = render(runScenario(scenario("tool-gallery")), "a1", "g6");
    const el = card(view, "g6");
    open(el);
    expect(el.querySelector(".pia-args th")?.textContent).toBe("q");
    expect(el.querySelector(".pia-args td")?.textContent).toBe("refreshToken repo:acme/app");
    expect(el.querySelector(".pia-json")?.textContent).toContain("total_count");
    click(buttonByText(el, "src/auth.ts"));
    expect(view.host.lastIntent("open.link")?.intent.url).toBe("https://github.com/acme/app/blob/main/src/auth.ts");
  });
});

describe("codemode", () => {
  it("nests child calls in a timeline with their own phase", () => {
    const view = render(getScenario("multi-approval")?.initial as ChatSnapshot, "a1", "t3");
    const el = card(view, "t3");
    expect(isOpen(el)).toBe(true); // a child waits for approval
    const child = el.querySelector<HTMLElement>('.pia-timeline .pia-tool[data-tool-id="t3/1"]');
    expect(child?.dataset.depth).toBe("1");
    expect(child?.textContent).toContain("Waiting for approval");
    expect(el.querySelector(".pia-code")?.textContent).toContain('searchTools("issues")');
    expect(el.textContent).toContain("Results of these calls are not saved in the session");
  });

  it("marks settled children whose results were not saved", () => {
    const call = toolCall("cm", "codemode", "codemode", {
      title: "script (3 lines)",
      args: { script: "await a();\nawait b();\n" },
      childrenResultsPersisted: false,
      children: [toolCall("cm/1", "read", "read", { title: "a.ts" })],
      result: { body: inlineText("done"), isError: false, estTokens: 2 },
    });
    const view = renderCall(call, "verbose");
    expect(card(view, "cm").textContent).toContain("Result was not saved.");
  });
});

describe("density", () => {
  it("standard keeps finished reads closed; verbose opens them; a manual toggle wins", () => {
    const final = runScenario(scenario("tools-read-bash"));
    const standard = render(final, "a1", "t1", "standard");
    const el = card(standard, "t1");
    expect(isOpen(el)).toBe(false);
    expect(el.querySelector(".pia-tool__panel")).toBeNull();
    click(trigger(el));
    expect(isOpen(el)).toBe(true);
    expect(standard.platform.store.getState().local.expanded.t1).toBe(true);
    expect(isOpen(card(render(final, "a1", "t1", "verbose"), "t1"))).toBe(true);
  });

  it("focus folds a turn into one line and keeps edits, errors and approvals visible", () => {
    const final = getScenario("multi-approval")?.initial as ChatSnapshot;
    const row = findRow(final, "a1");
    const items =
      row?.kind === "assistant"
        ? row.blocks.flatMap((b) => (b.kind === "tool" ? [{ call: b.call, rowId: "a1" }] : []))
        : [];
    const extra = toolCall("r9", "read", "read", {
      title: "README.md",
      result: { body: inlineText("x"), isError: false, estTokens: 2_000 },
    });
    const view = renderWithStore(
      final,
      <ToolGroup items={[...items, { call: extra, rowId: "a1" }]} density="focus" groupKey="tools:a1" />,
    );
    views.push(view);
    const summary = view.container.querySelector<HTMLElement>(".pia-toolgroup__summary");
    expect(summary?.textContent).toContain("4 tool calls");
    expect(summary?.textContent).toContain("≈2K tok");
    expect(summary?.getAttribute("aria-expanded")).toBe("false");
    const visible = () =>
      [...view.container.querySelectorAll<HTMLElement>(".pia-tool[data-depth='0']")].map((e) => e.dataset.toolId);
    // t1 (edit, approval) and t3 (codemode with a child approval) stay; t2 (queued bash) and r9 fold.
    expect(visible()).toEqual(["t1", "t3"]);
    click(summary);
    expect(visible()).toEqual(["t1", "t2", "t3", "r9"]);
  });

  it("standard and verbose render every card of a group", () => {
    const items = [
      { call: toolCall("a", "read", "read", { title: "a.ts" }), rowId: "r" },
      { call: toolCall("b", "ls", "ls", { title: "src" }), rowId: "r" },
    ];
    const view = renderWithStore(readySnapshot("t"), <ToolGroup items={items} density="standard" groupKey="g" />);
    views.push(view);
    expect(view.container.querySelector(".pia-toolgroup__summary")).toBeNull();
    expect(view.container.querySelectorAll(".pia-tool")).toHaveLength(2);
  });
});

describe("approvals", () => {
  it("highlights the card whose approval is selected in the dock", () => {
    const view = render(snapshotAt(scenario("edit-approval"), 3000), "a1", "t1");
    const el = card(view, "t1");
    expect(el.dataset.selected).toBeUndefined();
    click(buttonByText(el, "Show it"));
    expect(view.platform.store.getState().local.dockSelection).toBe("ap1");
    expect(el.dataset.selected).toBe("true");
  });
});
