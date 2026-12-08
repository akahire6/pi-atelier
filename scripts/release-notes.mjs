// Prints the release notes for a version: its section of CHANGELOG.md, with relative links pointing at the files of
// the release's tag (a GitHub release page would resolve them against itself and 404). Used by the release workflow.
//
//   node scripts/release-notes.mjs <version> <owner/repo> <tag> [changelog]
//
// Rewritten, outside code spans and fenced code: inline links and images (with or without a title), reference-style
// definitions, and <a href> / <img src> in HTML. Links point at https://github.com/<repo>/blob/<tag>/<path>, images
// at …/raw/<tag>/<path> so that they display. Absolute URLs, `mailto:` and other schemes, `//host/…` and `#anchors`
// stay as they are; `../../issues` and the like resolve as they do on GitHub (to …/<repo>/issues).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Keep a Changelog's link definitions for the headings (`[Unreleased]: …`, `[1.2.3]: …`) at the end of the file. */
const HEADING_LINK = /^\[(?:Unreleased|\d+\.\d+\.\d+[^\]]*)\]:\s/i;

/**
 * The lines under `## [version]` up to the next `## [` heading, without surrounding blank lines and without the
 * headings' link definitions that end the file.
 */
export function changelogSection(changelog, version) {
  const lines = changelog.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) return undefined;
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## ["));
  const section = lines.slice(start + 1, end < 0 ? undefined : end);
  while (section.length > 0 && (section.at(-1)?.trim() === "" || HEADING_LINK.test(section.at(-1) ?? ""))) {
    section.pop();
  }
  return section.join("\n").trim();
}

const isRelative = (dest) => dest !== "" && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(dest);

/** Rewrites the relative links of a Markdown text for a release of `repo` at `tag`. */
export function rewriteLinks(markdown, repo, tag) {
  const blob = `https://github.com/${repo}/blob/${tag}/`;
  const raw = `https://github.com/${repo}/raw/${tag}/`;
  const absolute = (dest, image) => {
    const bracketed = dest.startsWith("<") && dest.endsWith(">");
    const inner = bracketed ? dest.slice(1, -1) : dest;
    if (!isRelative(inner)) return dest;
    const url = new URL(inner, image ? raw : blob).href;
    return bracketed ? `<${url}>` : url;
  };

  // Reference definitions used by an image (`![alt][id]`, `![id][]`, `![id]`) point at the raw file.
  const imageRefs = new Set();
  for (const m of markdown.matchAll(/!\[([^\]]*)\](?:\[([^\]]*)\])?/g)) {
    imageRefs.add((m[2] || m[1]).trim().toLowerCase());
  }

  const TITLE = String.raw`(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?`;
  const inline = new RegExp(String.raw`(!?)(\[(?:[^\[\]]|\[[^\]]*\])*\])\(\s*(<[^>]*>|[^\s()]+)(${TITLE})\s*\)`, "g");
  const definition = /^( {0,3}\[([^\]]+)\]:\s*)(<[^>]*>|\S+)(.*)$/;
  const html = /(<(?:a|img)\b[^>]*?\b(href|src)=)(["'])([^"']*)\3/gi;

  // Code spans of a line, as [start, end) ranges: a backtick run up to the next run of the same length.
  const codeSpans = (line) => {
    const spans = [];
    const runs = [...line.matchAll(/`+/g)];
    for (let i = 0; i < runs.length; i++) {
      const close = runs.findIndex((r, j) => j > i && r[0].length === runs[i][0].length);
      if (close < 0) continue;
      spans.push([runs[i].index, runs[close].index + runs[close][0].length]);
      i = close;
    }
    return spans;
  };
  // The label is rewritten too: a linked image is `[![alt](image)](link)`.
  const rewriteInline = (text, inCode) =>
    text.replace(inline, (match, bang, label, dest, title, offset) =>
      inCode(offset) ? match : `${bang}${rewriteInline(label, () => false)}(${absolute(dest, bang === "!")}${title})`,
    );
  const rewriteLine = (line) => {
    const spans = codeSpans(line);
    const inCode = (offset) => spans.some(([a, b]) => offset >= a && offset < b);
    return rewriteInline(line, inCode).replace(html, (match, before, attr, quote, dest, offset) =>
      inCode(offset) ? match : `${before}${quote}${absolute(dest, attr.toLowerCase() === "src")}${quote}`,
    );
  };

  let fence = null;
  const out = [];
  for (const line of markdown.split("\n")) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
      out.push(line);
    } else if (fenceMatch) {
      fence = fenceMatch[1];
      out.push(line);
    } else {
      const def = definition.exec(line);
      out.push(
        def ? `${def[1]}${absolute(def[3], imageRefs.has(def[2].trim().toLowerCase()))}${def[4]}` : rewriteLine(line),
      );
    }
  }
  return out.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [version, repo, tag, file = path.join(root, "CHANGELOG.md")] = process.argv.slice(2);
  if (!version || !repo || !tag) {
    console.error("usage: node scripts/release-notes.mjs <version> <owner/repo> <tag> [changelog]");
    process.exit(2);
  }
  const section = changelogSection(fs.readFileSync(file, "utf8"), version);
  if (!section) {
    console.error(`${path.basename(file)} has no entries under "## [${version}]"`);
    process.exit(1);
  }
  process.stdout.write(`${rewriteLinks(section, repo, tag)}\n`);
}
