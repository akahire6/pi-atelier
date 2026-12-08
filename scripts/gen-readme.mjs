// Keeps the settings and keyboard shortcut tables of README.md and README.ja.md in step with the manifest.
//
//   node scripts/gen-readme.mjs           rewrite the generated blocks  (npm run readme:tables)
//   node scripts/gen-readme.mjs --check   fail when a block is stale     (npm run readme:check)
//
// The tables are built from package.json `contributes.configuration` / `contributes.keybindings` and the strings in
// package.nls.json / package.nls.ja.json (run `npm run gen:manifest` first). Each README marks the blocks with
//   <!-- generated:settings --> … <!-- /generated:settings -->
//   <!-- generated:keybindings --> … <!-- /generated:keybindings -->
// Everything outside the markers is written by hand.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const read = (name) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
const pkg = read("package.json");

const LANGS = {
  en: {
    readme: "README.md",
    nls: read("package.nls.json"),
    settingsHead: "| Setting | Default | Description |",
    machine: "† Machine-scoped: read from your user (or remote) settings only, never from a workspace's settings.",
    values: (list) => ` Values: ${list.join(", ")}`,
    keysHead: "| Command | Keys | When |",
    mac: "macOS",
    when: {
      anywhere: "Anywhere",
      toggle: "Anywhere; pressed in the chat, it returns to the editor",
      diff: "In the diff editor of a proposed change",
      approval: "An approval is waiting",
      editor: "A text editor has focus",
      chat: "The chat has focus",
      newSession: "The chat has focus and `piAtelier.chat.newSessionShortcut` is on",
    },
  },
  ja: {
    readme: "README.ja.md",
    nls: read("package.nls.ja.json"),
    settingsHead: "| 設定 | 既定値 | 説明 |",
    machine:
      "† マシン単位の設定: ユーザー設定(またはリモートの設定)からのみ読み込み、ワークスペースの設定は無視します。",
    values: (list) => `値: ${list.join("、")}`,
    keysHead: "| コマンド | キー | 有効な場面 |",
    mac: "macOS",
    when: {
      anywhere: "どこでも",
      toggle: "どこでも。チャットで押すとエディターに戻る",
      diff: "提案された変更の差分エディター",
      approval: "承認待ちがあるとき",
      editor: "テキストエディターにフォーカスがあるとき",
      chat: "チャットにフォーカスがあるとき",
      newSession: "チャットにフォーカスがあり、`piAtelier.chat.newSessionShortcut` がオンのとき",
    },
  },
};

function localize(value, nls) {
  if (typeof value !== "string") return value;
  const m = /^%(.+)%$/.exec(value);
  if (!m) return value;
  const text = nls[m[1]];
  if (typeof text !== "string") throw new Error(`gen-readme: missing nls key ${m[1]}`);
  return text;
}

/** One table cell: no line breaks, no bare pipes, `#setting#` links shown as code. */
function cell(text) {
  return String(text)
    .replace(/#(piAtelier\.[\w.]+)#/g, "`$1`")
    .replace(/\s*\n\s*/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim();
}

function formatDefault(value) {
  if (value === undefined) return "";
  if (typeof value === "string") return value === "" ? '`""`' : `\`${value}\``;
  return `\`${JSON.stringify(value)}\``;
}

function settingsBlock(lang) {
  const { nls } = lang;
  const sections = [...(pkg.contributes.configuration ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const out = [];
  let anyMachine = false;
  for (const section of sections) {
    out.push(`**${cell(localize(section.title, nls))}**`, "", lang.settingsHead, "| --- | --- | --- |");
    const props = Object.entries(section.properties ?? {}).sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0));
    for (const [key, prop] of props) {
      const machine = prop.scope === "machine" || prop.scope === "machine-overridable";
      anyMachine ||= machine;
      let description = localize(prop.markdownDescription ?? prop.description ?? "", nls);
      if (Array.isArray(prop.enum)) description += lang.values(prop.enum.map((v) => `\`${v}\``));
      out.push(`| \`${key}\`${machine ? " †" : ""} | ${formatDefault(prop.default)} | ${cell(description)} |`);
    }
    out.push("");
  }
  if (anyMachine) out.push(lang.machine, "");
  return out.join("\n").trim();
}

function formatKey(key) {
  return key
    .split(" ")
    .map((chord) =>
      chord
        .split("+")
        .map((part) => {
          const names = {
            cmd: "Cmd",
            ctrl: "Ctrl",
            alt: "Alt",
            shift: "Shift",
            enter: "Enter",
            backspace: "Backspace",
          };
          return names[part] ?? (part.length === 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1));
        })
        .join("+"),
    )
    .join(" ");
}

function whenHint(entries, lang) {
  const whens = entries.map((e) => e.when ?? "");
  const w = lang.when;
  if (whens.length > 1 && entries.some((e) => e.args?.toggle)) return w.toggle;
  const when = whens[0];
  if (!when) return w.anywhere;
  if (when.includes("piAtelier.viewingProposedDiff")) return w.diff;
  if (when.includes("config.piAtelier.chat.newSessionShortcut")) return w.newSession;
  if (when.includes("piAtelier.approvalPending")) return w.approval;
  if (when === "editorTextFocus") return w.editor;
  if (/(^|&&\s*)piAtelier\.chatFocused/.test(when)) return w.chat;
  return `\`${when}\``;
}

function keybindingsBlock(lang) {
  const { nls } = lang;
  const titles = new Map((pkg.contributes.commands ?? []).map((c) => [c.command, localize(c.title, nls)]));
  /** command + key + mac → entries, in manifest order */
  const groups = new Map();
  for (const kb of pkg.contributes.keybindings ?? []) {
    const id = `${kb.command}|${kb.key}|${kb.mac ?? ""}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(kb);
  }
  const out = [lang.keysHead, "| --- | --- | --- |"];
  for (const entries of groups.values()) {
    const kb = entries[0];
    const title = titles.get(kb.command) ?? kb.command;
    let keys = formatKey(kb.key);
    if (kb.mac && kb.mac !== kb.key) keys += ` (${lang.mac}: ${formatKey(kb.mac)})`;
    out.push(`| ${cell(title)} | ${cell(keys)} | ${cell(whenHint(entries, lang))} |`);
  }
  return out.join("\n");
}

function replaceBlock(text, name, body, file) {
  const re = new RegExp(`(<!-- generated:${name} -->)[\\s\\S]*?(<!-- /generated:${name} -->)`);
  if (!re.test(text)) throw new Error(`gen-readme: ${file} has no <!-- generated:${name} --> block`);
  return text.replace(re, (_, open, close) => `${open}\n\n${body}\n\n${close}`);
}

let stale = 0;
for (const lang of Object.values(LANGS)) {
  const file = path.join(root, lang.readme);
  const current = fs.readFileSync(file, "utf8");
  let next = replaceBlock(current, "settings", settingsBlock(lang), lang.readme);
  next = replaceBlock(next, "keybindings", keybindingsBlock(lang), lang.readme);
  if (next === current) continue;
  if (check) {
    stale++;
    console.error(`stale: ${lang.readme} (run npm run readme:tables)`);
  } else {
    fs.writeFileSync(file, next);
    console.log(`wrote ${lang.readme}`);
  }
}
if (check && stale > 0) process.exit(1);
if (check) console.log("readme tables ok");
