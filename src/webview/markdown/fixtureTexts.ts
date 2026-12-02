// Markdown texts used by the tests and the benchmark: every Markdown text in the fixture scenarios, plus documents
// that exercise the streaming edge cases of design §5 (nested lists, a table arriving row by row, a fence open at the
// end, reference links defined after use, CJK emphasis, math, raw HTML).

import { runScenario, SCENARIOS } from "@shared/protocol/fixtures";

export const EDGE_TEXTS: Record<string, string> = {
  cjkEmphasis: "**強調。**次の文",
  cjkMixed: "これは**重要。**です。*斜体、*あと~~取り消し。~~終わり。「**括弧**」も。",
  nestedLists:
    "1. First\n   - nested a\n   - nested b\n     1. deep\n2. Second\n\n- loose item\n\n  continued paragraph\n\n- [ ] todo\n- [x] done\n",
  tableRows: "| Name | Value |\n|:-----|------:|\n| a | 1 |\n| b | 2 |\n| c | `x \\| y` |\n\nAfter the table.",
  openFence: "Here is code:\n\n```ts\nconst a = 1;\nconst b = 2;\n",
  closedFenceThenText: "```python\nprint('hi')\n```\n\nDone, see `src/auth.ts:38`.",
  refsAfterUse:
    "See [the docs][docs] and [spec].\n\nMore text.\n\n[docs]: https://example.com/docs\n[spec]: ./SPEC.md#L10-L20",
  setextAndRules: "Title\n=====\n\nPara\n---\n\n***\n\n> quote\n> more\n\n>> nested quote",
  mathMix:
    "Inline $E = mc^2$ and \\(a^2+b^2\\), prices $5 and $10 stay text.\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n\\[ \\sum_i i \\]",
  html: 'Raw <b>bold</b> and <script>alert("x")</script>\n\n<div onclick="x()">block html</div>\n\nEnd &amp; entities &lt;ok&gt; &#x41;',
  images: "![diagram](https://example.com/a.png) and ![local](docs/arch.png)",
  links: "Visit https://example.com, [file](src/a.ts:12), [abs](file:///home/dev/app/x.ts#L3) and [anchor](#top).",
  pathsInText:
    "Changed src/webview/App.tsx:12-20 and ./README.md, not e.g. or v1.2.3; also `package.json` and `os.path`.",
  headingsCode: "# H1\n## H2\n### H3\n\n    indented code\n\n~~~\ntilde fence\n~~~\n",
  crlf: "Line one\r\nline two\r\n\r\n- a\r\n- b\r\n",
};

function collect(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const scenario of SCENARIOS) {
    const final = runScenario(scenario);
    for (const row of final.rows) {
      if (row.kind === "assistant") {
        row.blocks.forEach((block, i) => {
          if ((block.kind === "text" || block.kind === "thinking") && block.text) {
            out[`${scenario.id}/${row.id}/${i}`] = block.text;
          }
        });
      } else if (row.kind === "custom" || row.kind === "user") {
        out[`${scenario.id}/${row.id}`] = row.text;
      } else if ((row.kind === "compaction" || row.kind === "branchSummary") && row.summary) {
        out[`${scenario.id}/${row.id}`] = row.summary;
      }
    }
    if (final.plan) out[`${scenario.id}/plan`] = final.plan.markdown;
  }
  return out;
}

/** Every Markdown text of the fixtures, keyed by `scenario/row/block`. */
export const FIXTURE_TEXTS: Record<string, string> = collect();

export const ALL_TEXTS: Record<string, string> = { ...FIXTURE_TEXTS, ...EDGE_TEXTS };
