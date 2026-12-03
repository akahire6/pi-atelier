// The native "Sessions" TreeView (webview.md §6.2): project sessions grouped by date, then "Other projects"
// (loaded on demand). A thin adapter over SessionIndex and the pure helpers in sessionGroups.ts.

import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import type { Logger } from "../ports";
import {
  activityOf,
  type DateGroup,
  expandedGroup,
  groupByDate,
  groupByProject,
  type OpenChat,
  type SessionActivity,
} from "./sessionGroups";
import type { SessionIndex } from "./sessionIndex";
import { type SessionSummary, sessionTitle } from "./sessionSummary";

export type SessionsNode =
  | { kind: "loading" }
  | { kind: "group"; group: DateGroup; sessions: SessionSummary[]; expanded: boolean }
  | { kind: "others" }
  | { kind: "othersLoading" }
  | { kind: "othersEmpty" }
  | { kind: "project"; cwd: string; sessions: SessionSummary[] }
  | { kind: "session"; summary: SessionSummary; other: boolean };

export type SessionNode = Extract<SessionsNode, { kind: "session" }>;

export function isSessionNode(value: unknown): value is SessionNode {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "session" &&
    typeof (value as { summary?: { file?: unknown } }).summary?.file === "string"
  );
}

/**
 * The session a command argument names, as the index knows it; undefined for anything the index does not list.
 * `piAtelier.sessions.*` can be called with any argument (by another extension, or a `command:` link), so its file
 * and folder are never taken from the argument itself (security audit B-9).
 */
export function indexedSession(
  arg: unknown,
  index: { find(file: string): SessionSummary | undefined },
): SessionSummary | undefined {
  return isSessionNode(arg) ? index.find(arg.summary.file) : undefined;
}

export function groupLabel(group: DateGroup): string {
  switch (group) {
    case "today":
      return vscode.l10n.t("Today");
    case "yesterday":
      return vscode.l10n.t("Yesterday");
    case "last7":
      return vscode.l10n.t("Last 7 days");
    case "older":
      return vscode.l10n.t("Older");
  }
}

/** `~/…` for paths in the home folder. */
export function tildify(p: string, homeDir = os.homedir()): string {
  return homeDir && (p === homeDir || p.startsWith(homeDir + path.sep)) ? `~${p.slice(homeDir.length)}` : p;
}

function locale(): string {
  return vscode.env.language || "en";
}

/** Time for a session row: the time today and yesterday, the weekday this week, the date before. */
export function formatWhen(time: number, group: DateGroup): string {
  const date = new Date(time);
  try {
    switch (group) {
      case "today":
      case "yesterday":
        return new Intl.DateTimeFormat(locale(), { hour: "2-digit", minute: "2-digit" }).format(date);
      case "last7":
        return new Intl.DateTimeFormat(locale(), { weekday: "short", hour: "2-digit", minute: "2-digit" }).format(date);
      case "older":
        return new Intl.DateTimeFormat(locale(), { year: "numeric", month: "short", day: "numeric" }).format(date);
    }
  } catch {
    return date.toLocaleString();
  }
}

export function formatDateTime(time: number): string {
  try {
    return new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(time));
  } catch {
    return new Date(time).toLocaleString();
  }
}

export function sessionLabel(summary: SessionSummary): string {
  return sessionTitle(summary) ?? vscode.l10n.t("(no messages)");
}

export interface SessionsProviderDeps {
  index: SessionIndex;
  openChats(): OpenChat[];
  logger: Logger;
  now?(): Date;
}

export class SessionsTreeProvider implements vscode.TreeDataProvider<SessionsNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<SessionsNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly deps: SessionsProviderDeps;
  /** Root nodes of the last render (for reveal). */
  private roots: SessionsNode[] = [];

  constructor(deps: SessionsProviderDeps) {
    this.deps = deps;
  }

  /** Redraws everything (the index changed, a chat opened or closed, the day changed). */
  refresh(): void {
    this.emitter.fire(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
  }

  /** The "Other projects" node of the last render, for revealing it. */
  othersNode(): SessionsNode | undefined {
    return this.roots.find((node) => node.kind === "others");
  }

  /** Only top-level nodes are ever revealed. */
  getParent(_element: SessionsNode): SessionsNode | undefined {
    return undefined;
  }

  getChildren(element?: SessionsNode): SessionsNode[] {
    const { index } = this.deps;
    index.start();
    if (!element) {
      const project = index.projectSessions();
      if (index.status !== "ready" && project.length === 0) {
        this.roots = [{ kind: "loading" }];
        return this.roots;
      }
      const buckets = groupByDate(project, this.deps.now?.() ?? new Date());
      const open = expandedGroup(buckets);
      const roots: SessionsNode[] = buckets.map((bucket) => ({
        kind: "group",
        group: bucket.group,
        sessions: bucket.sessions,
        expanded: bucket.group === open,
      }));
      // With no session here, the welcome view offers to show the other projects.
      if (roots.length > 0 || index.othersReady) roots.push({ kind: "others" });
      this.roots = roots;
      return roots;
    }
    switch (element.kind) {
      case "group":
        return element.sessions.map((summary) => ({ kind: "session", summary, other: false }));
      case "others": {
        const others = index.otherSessions();
        if (!others) {
          this.loadOthers();
          return [{ kind: "othersLoading" }];
        }
        if (others.length === 0) return [{ kind: "othersEmpty" }];
        return groupByProject(others).map((bucket) => ({
          kind: "project",
          cwd: bucket.cwd,
          sessions: bucket.sessions,
        }));
      }
      case "project":
        return element.sessions.map((summary) => ({ kind: "session", summary, other: true }));
      default:
        return [];
    }
  }

  /** Starts loading the other projects; the index's change event redraws the view when they are in. */
  loadOthers(): Promise<void> {
    return this.deps.index.loadOthers().catch((err: unknown) => {
      this.deps.logger.warn(`loading other projects' sessions failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  getTreeItem(element: SessionsNode): vscode.TreeItem {
    switch (element.kind) {
      case "loading": {
        const item = new vscode.TreeItem(vscode.l10n.t("Loading sessions…"));
        item.iconPath = new vscode.ThemeIcon("loading~spin");
        return item;
      }
      case "group": {
        const item = new vscode.TreeItem(
          groupLabel(element.group),
          element.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = `group:${element.group}`;
        item.description = String(element.sessions.length);
        item.contextValue = "sessionGroup";
        return item;
      }
      case "others": {
        const item = new vscode.TreeItem(vscode.l10n.t("Other projects"), vscode.TreeItemCollapsibleState.Collapsed);
        item.id = "group:others";
        item.iconPath = new vscode.ThemeIcon("folder-library");
        item.tooltip = vscode.l10n.t("Sessions started in other folders");
        const others = this.deps.index.otherSessions();
        if (others) item.description = String(others.length);
        item.contextValue = "sessionOthers";
        return item;
      }
      case "othersLoading": {
        const item = new vscode.TreeItem(vscode.l10n.t("Loading other projects…"));
        item.iconPath = new vscode.ThemeIcon("loading~spin");
        return item;
      }
      case "othersEmpty":
        return new vscode.TreeItem(vscode.l10n.t("No sessions in other folders"));
      case "project": {
        const item = new vscode.TreeItem(
          path.basename(element.cwd) || element.cwd,
          vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = `project:${element.cwd}`;
        item.description = tildify(element.cwd);
        item.tooltip = element.cwd;
        item.iconPath = vscode.ThemeIcon.Folder;
        item.contextValue = "sessionProject";
        return item;
      }
      case "session":
        return this.sessionItem(element);
    }
  }

  private sessionItem(element: SessionNode): vscode.TreeItem {
    const { summary } = element;
    const activity = activityOf(summary.file, this.deps.openChats());
    const item = new vscode.TreeItem(sessionLabel(summary), vscode.TreeItemCollapsibleState.None);
    item.id = `session:${summary.file}`;
    const group = groupByDate([summary], this.deps.now?.() ?? new Date())[0]?.group ?? "older";
    const when = formatWhen(summary.updated, group);
    const count = vscode.l10n.t("{0} msg", summary.messageCount);
    item.description =
      activity === "running"
        ? vscode.l10n.t("running")
        : activity === "open"
          ? `${vscode.l10n.t("open")} · ${when}`
          : `${when} · ${count}`;
    item.iconPath = activityIcon(activity);
    item.tooltip = sessionTooltip(summary, activity);
    item.contextValue = activity === "closed" ? "session" : "session.open";
    item.command = { command: "piAtelier.sessions.open", title: vscode.l10n.t("Open Session"), arguments: [element] };
    return item;
  }
}

function activityIcon(activity: SessionActivity): vscode.ThemeIcon {
  switch (activity) {
    case "running":
      return new vscode.ThemeIcon("loading~spin");
    case "open":
      return new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("charts.green"));
    case "closed":
      return new vscode.ThemeIcon("circle-outline");
  }
}

export function sessionTooltip(summary: SessionSummary, activity: SessionActivity): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  const title = sessionTitle(summary, 200);
  if (title) {
    md.appendMarkdown("**");
    md.appendText(title);
    md.appendMarkdown("**\n\n");
  }
  if (summary.name && summary.firstMessage) {
    md.appendText(sessionTitle({ firstMessage: summary.firstMessage }, 300) ?? "");
    md.appendMarkdown("\n\n");
  }
  const lines: string[] = [];
  if (activity === "running") lines.push(vscode.l10n.t("The agent is working in this session."));
  else if (activity === "open") lines.push(vscode.l10n.t("Open in a chat."));
  lines.push(vscode.l10n.t("Updated: {0}", formatDateTime(summary.updated)));
  lines.push(vscode.l10n.t("Created: {0}", formatDateTime(summary.created)));
  lines.push(vscode.l10n.t("Messages: {0}", summary.messageCount));
  lines.push(vscode.l10n.t("Folder: {0}", tildify(summary.cwd)));
  lines.push(vscode.l10n.t("File: {0}", tildify(summary.file)));
  if (summary.parentSession) lines.push(vscode.l10n.t("Forked from: {0}", tildify(summary.parentSession)));
  if (summary.version !== undefined && summary.version < 3) {
    lines.push(vscode.l10n.t("Older session format: Pi updates the file when it opens it."));
  }
  for (const line of lines) {
    md.appendText(line);
    md.appendMarkdown("  \n");
  }
  return md;
}
