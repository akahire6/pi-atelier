// The native "Session tree" TreeView for the focused chat (webview.md §6.2). Renders SessionTreeController's
// shaped tree; the words around raw data (prefixes, "current", filter names) are localized here.

import * as vscode from "vscode";
import { formatDateTime, tildify } from "./sessionsView";
import type { EntryDisplay, EntryNode, TreeFilter, TreeNode } from "./sessionTree";
import type { SessionTreeController } from "./treeController";

export function filterLabel(filter: TreeFilter): string {
  switch (filter) {
    case "default":
      return vscode.l10n.t("Default");
    case "no-tools":
      return vscode.l10n.t("No tools");
    case "user-only":
      return vscode.l10n.t("User messages only");
    case "labeled-only":
      return vscode.l10n.t("Labeled only");
    case "all":
      return vscode.l10n.t("All entries");
  }
}

export function filterDetail(filter: TreeFilter): string {
  switch (filter) {
    case "default":
      return vscode.l10n.t("Messages, tool results, summaries; no settings or bookkeeping entries");
    case "no-tools":
      return vscode.l10n.t("Like Default, without tool results");
    case "user-only":
      return vscode.l10n.t("Only your messages");
    case "labeled-only":
      return vscode.l10n.t("Only entries with a label");
    case "all":
      return vscode.l10n.t("Everything, including model changes, labels and extension data");
  }
}

/** One line for an entry: raw data, with localized words where Pi shows its own. */
export function entryText(display: EntryDisplay): string {
  switch (display.kind) {
    case "user":
      return display.text || vscode.l10n.t("(empty message)");
    case "assistant":
      return display.text;
    case "assistantAborted":
      return vscode.l10n.t("(aborted)");
    case "assistantError":
      return display.text;
    case "assistantEmpty":
      return vscode.l10n.t("(no content)");
    case "tool":
      return display.text;
    case "bash":
      return `$ ${display.text}`;
    case "message":
      return `[${display.role}]`;
    case "customMessage":
      return `[${display.customType}] ${display.text}`.trim();
    case "compaction":
      return vscode.l10n.t("Compaction ({0}k tokens)", Math.round(display.tokensBefore / 1000));
    case "branchSummary":
      return vscode.l10n.t("Branch summary: {0}", display.text);
    case "model":
      return vscode.l10n.t("Model: {0}", display.modelId);
    case "thinking":
      return vscode.l10n.t("Thinking level: {0}", display.level);
    case "custom":
      return vscode.l10n.t("Extension data: {0}", display.customType);
    case "contextEdit":
      return display.omit
        ? vscode.l10n.t("Context edit: omit {0}", display.targetId)
        : vscode.l10n.t("Context edit: replace {0}", display.targetId);
    case "label":
      return display.label ? vscode.l10n.t("Label: {0}", display.label) : vscode.l10n.t("Label cleared");
    case "title":
      return display.name ? vscode.l10n.t("Session name: {0}", display.name) : vscode.l10n.t("Session name cleared");
    case "unknown":
      return `[${display.type}]`;
  }
}

function entryKindName(display: EntryDisplay): string {
  switch (display.kind) {
    case "user":
      return vscode.l10n.t("User");
    case "assistant":
    case "assistantAborted":
    case "assistantError":
    case "assistantEmpty":
      return vscode.l10n.t("Assistant");
    case "tool":
      return vscode.l10n.t("Tool result");
    case "bash":
      return vscode.l10n.t("Shell command");
    case "compaction":
      return vscode.l10n.t("Compaction");
    case "branchSummary":
      return vscode.l10n.t("Branch summary");
    default:
      return vscode.l10n.t("Entry");
  }
}

function entryIcon(display: EntryDisplay): string {
  switch (display.kind) {
    case "user":
      return "account";
    case "assistant":
    case "assistantEmpty":
      return "sparkle";
    case "assistantAborted":
      return "circle-slash";
    case "assistantError":
      return "error";
    case "tool":
      return display.isError ? "warning" : "tools";
    case "bash":
      return "terminal";
    case "customMessage":
      return "extensions";
    case "compaction":
      return "fold";
    case "branchSummary":
      return "note";
    case "model":
      return "settings-gear";
    case "thinking":
      return "lightbulb";
    case "custom":
      return "symbol-property";
    case "contextEdit":
      return "edit";
    case "label":
      return "tag";
    case "title":
      return "symbol-text";
    default:
      return "comment";
  }
}

function entryTooltip(node: EntryNode): vscode.MarkdownString {
  const { entry, display } = node;
  const md = new vscode.MarkdownString();
  const time = Date.parse(entry.timestamp);
  md.appendMarkdown("**");
  md.appendText(entryKindName(display));
  md.appendMarkdown("**");
  if (!Number.isNaN(time)) {
    md.appendText(` · ${formatDateTime(time)}`);
  }
  md.appendMarkdown("\n\n");
  const body =
    entry.summary ??
    (entry.type === "message" && entry.role === "bashExecution" ? entry.command : undefined) ??
    entry.text ??
    entry.errorMessage;
  if (body) {
    md.appendText(body);
    md.appendMarkdown("\n\n");
  } else if (display.kind === "tool") {
    md.appendText(display.text);
    md.appendMarkdown("\n\n");
  }
  if (node.label) {
    const at = Date.parse(node.label.timestamp);
    md.appendText(
      Number.isNaN(at)
        ? vscode.l10n.t("Label: {0}", node.label.label)
        : vscode.l10n.t("Label: {0} (set {1})", node.label.label, formatDateTime(at)),
    );
    md.appendMarkdown("  \n");
  }
  if (node.current) {
    md.appendText(vscode.l10n.t("The conversation continues from here."));
    md.appendMarkdown("  \n");
  }
  return md;
}

export class SessionTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly controller: SessionTreeController) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
  }

  getChildren(element?: TreeNode): TreeNode[] {
    const state = this.controller.state;
    if (state.kind !== "ready") return [];
    return element ? element.children : state.tree.roots;
  }

  getParent(element: TreeNode): TreeNode | undefined {
    const state = this.controller.state;
    return state.kind === "ready" ? state.tree.parents.get(element.id) : undefined;
  }

  /** The node marked current, for "reveal current". */
  currentNode(): TreeNode | undefined {
    const state = this.controller.state;
    if (state.kind !== "ready" || !state.tree.currentId) return undefined;
    return state.tree.nodes.get(state.tree.currentId);
  }

  /** What the view says instead of (or above) the tree. */
  message(): string | undefined {
    const state = this.controller.state;
    switch (state.kind) {
      case "noChat":
        return vscode.l10n.t("Open a chat to see its session tree.");
      case "noFile":
        return vscode.l10n.t("Pi saves the session after the first reply.");
      case "incognito":
        return vscode.l10n.t("An incognito chat has no session tree: Pi keeps it in memory only.");
      case "loading":
        return vscode.l10n.t("Loading the session…");
      case "missing":
        return vscode.l10n.t("The session file {0} no longer exists.", tildify(state.file));
      case "ready":
        return state.tree.visibleCount === 0 ? vscode.l10n.t("No entries match this filter.") : undefined;
    }
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    if (element.kind === "branch") {
      const item = new vscode.TreeItem(
        vscode.l10n.t("{0} branches", element.children.length),
        element.onActivePath ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = element.id;
      item.iconPath = new vscode.ThemeIcon("repo-forked");
      item.contextValue = "treeBranch";
      return item;
    }
    const collapsible =
      element.children.length === 0
        ? vscode.TreeItemCollapsibleState.None
        : element.onActivePath
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed;
    const item = new vscode.TreeItem(entryText(element.display) || " ", collapsible);
    item.id = element.id;
    const description: string[] = [];
    if (element.label) description.push(`#${element.label.label}`);
    if (element.current) description.push(`◀ ${vscode.l10n.t("current")}`);
    if (description.length > 0) item.description = description.join("  ");
    item.tooltip = entryTooltip(element);
    item.iconPath = new vscode.ThemeIcon(
      entryIcon(element.display),
      element.current ? new vscode.ThemeColor("charts.green") : undefined,
    );
    const isUser = element.entry.type === "message" && element.entry.role === "user";
    item.contextValue = isUser ? "treeEntry.user" : "treeEntry";
    item.accessibilityInformation = {
      label: [entryKindName(element.display), entryText(element.display), ...description].join(", "),
    };
    return item;
  }
}
