// The "Pi Atelier" activity-bar views (webview.md §6.2): Sessions and Session tree. Composition only; the logic
// is in the vscode-free modules next to this file.
//
// Nothing is read at activation: the index starts when the Sessions view first asks for its items (or when a
// command needs it), and everything runs in the background.

import os from "node:os";
import { NS } from "@shared/identity";
import * as vscode from "vscode";
import type { KeyValueStore, Logger, PiLauncher } from "../ports";
import { resolveAgentDir } from "../services/agentDir";
import type { ChatHub } from "../webview/chatHub";
import type { ChatRegistry } from "../webview/registry";
import type { ChatLocationPref } from "../webview/settingsMap";
import { registerViewCommands } from "./commands";
import { chatFile, listOpenChats } from "./sessionActions";
import { openChatsSignature } from "./sessionGroups";
import { SessionIndex } from "./sessionIndex";
import { resolveSessionLocation } from "./sessionLocation";
import { type SessionsNode, SessionsTreeProvider } from "./sessionsView";
import type { TreeNode } from "./sessionTree";
import { SessionTreeController } from "./treeController";
import { filterLabel, SessionTreeProvider } from "./treeView";

export const VIEW_IDS = { sessions: `${NS}.sessions`, tree: `${NS}.tree` } as const;

export interface SessionViewsDeps {
  hub: ChatHub;
  registry: ChatRegistry;
  launcher: PiLauncher;
  logger: Logger;
  /**
   * The environment a Pi process gets (process ← login shell ← `piAtelier.pi.env`): it decides the agent dir and
   * the session dir (`PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`).
   */
  piEnvironment(): Promise<Readonly<Record<string, string | undefined>>>;
  /** `piAtelier.pi.extraArgs` (a `--session-dir` there moves the sessions). */
  piExtraArgs(): readonly string[];
  /** `piAtelier.chat.preferredLocation`: where "Open Session" opens it. */
  preferredLocation(): ChatLocationPref;
  /** Workspace state, for the tree filter. */
  store: KeyValueStore;
  homeDir?: string;
}

function workspaceCwds(homeDir: string): string[] {
  const folders = (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => folder.uri.fsPath);
  // A window without a folder starts its chats in the home folder (chatHub.defaultCwd).
  return folders.length > 0 ? folders : [homeDir];
}

function msUntilMidnight(): number {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  return Math.max(60_000, next.getTime() - now.getTime());
}

export interface SessionViews {
  disposables: vscode.Disposable[];
  /**
   * The session index behind the Sessions view, also used for session titles in questions and for collecting the
   * checkpoints of deleted sessions. It starts on first use.
   */
  index: SessionIndex;
}

export function activateSessionViews(deps: SessionViewsDeps): SessionViews {
  const { hub, registry, logger } = deps;
  const homeDir = deps.homeDir ?? os.homedir();
  const disposables: vscode.Disposable[] = [];

  const index = new SessionIndex({
    location: async () => {
      const env = await deps.piEnvironment();
      const cwds = workspaceCwds(homeDir);
      const location = await resolveSessionLocation({
        agentDir: resolveAgentDir({ env, homeDir, ...(cwds[0] ? { cwd: cwds[0] } : {}) }),
        env,
        extraArgs: deps.piExtraArgs(),
        homeDir,
        ...(cwds[0] ? { baseDir: cwds[0] } : {}),
      });
      logger.info(
        `sessions: ${location.kind === "flat" ? `custom directory ${location.dir}` : `per-folder under ${location.root}`}`,
      );
      return location;
    },
    projectCwds: () => workspaceCwds(homeDir),
    logger,
  });
  disposables.push({ dispose: () => index.dispose() });

  // --- Sessions view ---------------------------------------------------------------------------------

  const openChats = () => listOpenChats(registry);
  const sessions = new SessionsTreeProvider({ index, openChats, logger });
  const sessionsView = vscode.window.createTreeView<SessionsNode>(VIEW_IDS.sessions, {
    treeDataProvider: sessions,
    showCollapseAll: true,
  });
  disposables.push(sessions, sessionsView);

  const updateSessionsMessage = () => {
    const empty = index.status === "ready" && index.projectSessions().length === 0 && index.othersReady;
    sessionsView.message = empty ? vscode.l10n.t("No Pi sessions for this workspace yet.") : undefined;
  };
  disposables.push({
    dispose: index.onDidChange(() => {
      updateSessionsMessage();
      sessions.refresh();
    }),
  });

  // Open chats: redraw when a chat opens, closes, gets a session file, or starts / stops working.
  let chatsSignature = "";
  const onChatsChanged = () => {
    const signature = openChatsSignature(openChats());
    if (signature === chatsSignature) return;
    const filesBefore = new Set(chatsSignature.split("\n").map((line) => line.split("|")[0]));
    chatsSignature = signature;
    sessions.refresh();
    // A chat that just got its session file: Pi created it, so read it now rather than at the next event.
    for (const chat of openChats()) {
      if (chat.file && !filesBefore.has(chat.file) && index.status !== "idle") void index.refreshFile(chat.file);
    }
  };

  // Midnight: Today becomes Yesterday.
  let midnight: ReturnType<typeof setTimeout> | undefined;
  const scheduleMidnight = () => {
    midnight = setTimeout(() => {
      sessions.refresh();
      scheduleMidnight();
    }, msUntilMidnight());
  };
  scheduleMidnight();
  disposables.push({ dispose: () => midnight && clearTimeout(midnight) });

  // --- Session tree view -----------------------------------------------------------------------------

  const tree = new SessionTreeController({
    focused: () => {
      const session = hub.target()?.link.session;
      if (!session) return undefined;
      let leafId: string | null | undefined;
      try {
        const current = session.snapshot().session;
        leafId = current ? current.leafId : undefined;
      } catch {
        leafId = undefined;
      }
      return { session, file: chatFile(registry, session), leafId };
    },
    store: deps.store,
    homeDir,
    logger,
  });
  const treeProvider = new SessionTreeProvider(tree);
  const treeView = vscode.window.createTreeView<TreeNode>(VIEW_IDS.tree, {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  disposables.push({ dispose: () => tree.dispose() }, treeProvider, treeView);

  const renderTree = () => {
    treeView.message = treeProvider.message();
    treeView.description = tree.filter === "default" ? undefined : filterLabel(tree.filter);
    treeProvider.refresh();
  };
  disposables.push({ dispose: tree.onDidChange(renderTree) });
  renderTree();

  const offRegistry = registry.onDidChange(() => {
    onChatsChanged();
    tree.sync();
  });
  disposables.push(
    { dispose: offRegistry },
    hub.onDidChangeTarget(() => tree.sync()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void index.refresh()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${NS}.pi`)) void index.relocate();
    }),
  );
  tree.sync();

  disposables.push(
    ...registerViewCommands({
      hub,
      chats: registry,
      launcher: deps.launcher,
      logger,
      index,
      sessions,
      sessionsView,
      tree,
      treeProvider,
      treeView,
      preferredLocation: deps.preferredLocation,
    }),
  );
  return { disposables, index };
}
