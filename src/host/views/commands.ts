// Commands of the Sessions and Session tree views (`piAtelier.sessions.*`, `piAtelier.tree.*`).

import fs from "node:fs";
import { NS } from "@shared/identity";
import type { ReplyErrorCode, SummarizeMode } from "@shared/protocol/intents";
import * as vscode from "vscode";
import type { IntentResult, Logger, PiLauncher } from "../ports";
import type { ChatHub } from "../webview/chatHub";
import type { ChatLocationPref } from "../webview/settingsMap";
import {
  type ChatSource,
  classifyIntent,
  findChatFor,
  forkIntent,
  labelIntent,
  navigateIntent,
  normalizeSessionName,
  renameSession,
  safeIntent,
} from "./sessionActions";
import { searchList } from "./sessionGroups";
import type { SessionIndex } from "./sessionIndex";
import { type SessionSummary, sessionTitle } from "./sessionSummary";
import {
  formatDateTime,
  isSessionNode,
  type SessionsNode,
  type SessionsTreeProvider,
  sessionLabel,
  tildify,
} from "./sessionsView";
import { type EntryNode, TREE_FILTERS, type TreeNode } from "./sessionTree";
import type { SessionTreeController } from "./treeController";
import { filterDetail, filterLabel, type SessionTreeProvider } from "./treeView";

export const VIEW_COMMANDS = {
  sessionsRefresh: `${NS}.sessions.refresh`,
  sessionsSearch: `${NS}.sessions.search`,
  sessionsOpen: `${NS}.sessions.open`,
  sessionsOpenInNewTab: `${NS}.sessions.openInNewTab`,
  sessionsRename: `${NS}.sessions.rename`,
  sessionsDelete: `${NS}.sessions.delete`,
  sessionsRevealFile: `${NS}.sessions.revealFile`,
  sessionsCopyId: `${NS}.sessions.copyId`,
  sessionsShowOtherProjects: `${NS}.sessions.showOtherProjects`,
  treeNavigate: `${NS}.tree.navigate`,
  treeSetLabel: `${NS}.tree.setLabel`,
  treeForkFromHere: `${NS}.tree.forkFromHere`,
  treeSetFilter: `${NS}.tree.setFilter`,
  treeRevealCurrent: `${NS}.tree.revealCurrent`,
} as const;

export interface ViewCommandDeps {
  hub: ChatHub;
  chats: ChatSource;
  launcher: PiLauncher;
  logger: Logger;
  index: SessionIndex;
  sessions: SessionsTreeProvider;
  sessionsView: vscode.TreeView<SessionsNode>;
  tree: SessionTreeController;
  treeProvider: SessionTreeProvider;
  treeView: vscode.TreeView<TreeNode>;
  preferredLocation(): ChatLocationPref;
}

function errorText(code: ReplyErrorCode): string {
  switch (code) {
    case "invalid":
      return vscode.l10n.t("The request was not valid.");
    case "notReady":
      return vscode.l10n.t("Pi is not ready yet.");
    case "busy":
      return vscode.l10n.t("This is not possible while the agent is working.");
    case "notFound":
      return vscode.l10n.t("That item no longer exists.");
    case "expired":
      return vscode.l10n.t("That request was already answered.");
    case "refused":
      return vscode.l10n.t("This is not allowed here.");
    case "failed":
      return vscode.l10n.t("The action failed. See the log for details.");
  }
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? text;
}

function isEntryNode(value: unknown): value is EntryNode {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "entry" &&
    typeof (value as { id?: unknown }).id === "string"
  );
}

export function registerViewCommands(deps: ViewCommandDeps): vscode.Disposable[] {
  const { hub, chats, logger, index, sessions, tree } = deps;

  const register = (id: string, handler: (...args: never[]) => unknown) =>
    vscode.commands.registerCommand(id, async (...args: never[]) => {
      try {
        await handler(...args);
      } catch (err) {
        logger.error(`command ${id} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        void vscode.window.showErrorMessage(errorText("failed"));
      }
    });

  /** The session of a view item, or one picked from the search when the command came from elsewhere. */
  const sessionArg = async (arg: unknown): Promise<SessionSummary | undefined> => {
    if (isSessionNode(arg)) return index.find(arg.summary.file) ?? arg.summary;
    return pickSession();
  };

  const exists = (summary: SessionSummary): boolean => {
    if (fs.existsSync(summary.file)) return true;
    void vscode.window.showWarningMessage(
      vscode.l10n.t("The session file {0} no longer exists.", tildify(summary.file)),
    );
    void index.refreshFile(summary.file);
    return false;
  };

  const open = async (summary: SessionSummary, where: "sidebar" | "panel") => {
    if (!exists(summary)) return;
    await hub.openSession({ file: summary.file, cwd: summary.cwd, where });
  };

  const preferred = (): "sidebar" | "panel" => (deps.preferredLocation() === "editor" ? "panel" : "sidebar");

  // --- search --------------------------------------------------------------------------------------

  type SearchItem = vscode.QuickPickItem & { summary?: SessionSummary };
  const newTabButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon("empty-window"),
    tooltip: vscode.l10n.t("Open in New Tab"),
  };

  /** QuickPick over every session (names and first messages). Resolves the picked one, or opens it. */
  const searchSessions = (mode: "open" | "pick"): Promise<SessionSummary | undefined> =>
    new Promise((resolve) => {
      index.start();
      const quickPick = vscode.window.createQuickPick<SearchItem>();
      quickPick.title = vscode.l10n.t("Search Sessions");
      quickPick.placeholder = vscode.l10n.t("Search by session name or first message");
      quickPick.matchOnDescription = true;
      quickPick.matchOnDetail = true;
      const build = (): SearchItem[] => {
        const items: SearchItem[] = [];
        let separated = false;
        for (const { session, other } of searchList(index.projectSessions(), index.otherSessions())) {
          if (other && !separated) {
            items.push({ label: vscode.l10n.t("Other projects"), kind: vscode.QuickPickItemKind.Separator });
            separated = true;
          }
          const first = session.name ? sessionTitle({ firstMessage: session.firstMessage }, 120) : undefined;
          items.push({
            label: sessionLabel(session),
            description: other
              ? `${formatDateTime(session.updated)} · ${tildify(session.cwd)}`
              : formatDateTime(session.updated),
            ...(first ? { detail: first } : {}),
            summary: session,
            ...(mode === "open" ? { buttons: [newTabButton] } : {}),
          });
        }
        return items;
      };
      quickPick.items = build();
      if (!index.othersReady) {
        quickPick.busy = true;
        void index.loadOthers().finally(() => {
          const active = quickPick.activeItems[0]?.summary?.file;
          quickPick.items = build();
          if (active) {
            const again = quickPick.items.find((item) => item.summary?.file === active);
            if (again) quickPick.activeItems = [again];
          }
          quickPick.busy = false;
        });
      }
      let done = false;
      const finish = (summary: SessionSummary | undefined) => {
        if (done) return;
        done = true;
        quickPick.hide();
        resolve(summary);
      };
      quickPick.onDidAccept(() => {
        const summary = quickPick.selectedItems[0]?.summary;
        if (summary && mode === "open") void open(summary, preferred());
        finish(summary);
      });
      quickPick.onDidTriggerItemButton((event) => {
        const summary = event.item.summary;
        if (summary) void open(summary, "panel");
        finish(summary);
      });
      quickPick.onDidHide(() => {
        finish(undefined);
        quickPick.dispose();
      });
      quickPick.show();
    });

  const pickSession = () => searchSessions("pick");

  // --- tree helpers --------------------------------------------------------------------------------

  const focusedSession = () => {
    const session = tree.session;
    if (!session) void vscode.window.showInformationMessage(vscode.l10n.t("Open a Pi Atelier chat first."));
    return session;
  };

  const report = (result: IntentResult, notAvailable: string, notInChat?: string): boolean => {
    const outcome = classifyIntent(result);
    if (outcome === "notAvailable") {
      void vscode.window.showInformationMessage(notAvailable);
      return false;
    }
    if (outcome === "notInChat" && notInChat) {
      if (!result.ok) logger.info(`session tree action: ${result.error.message}`);
      void vscode.window.showInformationMessage(notInChat);
      return false;
    }
    if ((outcome === "failed" || outcome === "notInChat") && !result.ok) {
      logger.warn(`session tree action failed: ${result.error.code}: ${result.error.message}`);
      void vscode.window.showWarningMessage(errorText(result.error.code));
      return false;
    }
    return outcome === "done";
  };

  const entryArg = (arg: unknown): EntryNode | undefined => {
    if (isEntryNode(arg)) return arg;
    const selected = deps.treeView.selection[0];
    return isEntryNode(selected) ? selected : undefined;
  };

  return [
    register(VIEW_COMMANDS.sessionsRefresh, async () => {
      await index.relocate();
      sessions.refresh();
      await tree.reload();
    }),

    register(VIEW_COMMANDS.sessionsSearch, () => searchSessions("open")),

    register(VIEW_COMMANDS.sessionsOpen, async (arg?: unknown) => {
      const summary = isSessionNode(arg) ? arg.summary : await pickSession();
      if (summary) await open(summary, preferred());
    }),

    register(VIEW_COMMANDS.sessionsOpenInNewTab, async (arg?: unknown) => {
      const summary = isSessionNode(arg) ? arg.summary : await pickSession();
      if (summary) await open(summary, "panel");
    }),

    register(VIEW_COMMANDS.sessionsShowOtherProjects, async () => {
      await sessions.loadOthers();
      sessions.refresh();
      const node = sessions.othersNode() ?? { kind: "others" };
      try {
        await deps.sessionsView.reveal(node, { expand: true, focus: true, select: false });
      } catch {
        // The view is not visible: the group is there when it is.
      }
    }),

    register(VIEW_COMMANDS.sessionsRename, async (arg?: unknown) => {
      const summary = await sessionArg(arg);
      if (!summary || !exists(summary)) return;
      const value = await vscode.window.showInputBox({
        title: vscode.l10n.t("Rename Session"),
        prompt: vscode.l10n.t("Pi shows this name in its own session list too."),
        value: summary.name ?? sessionTitle(summary, 60) ?? "",
        validateInput: (text) => (normalizeSessionName(text) ? undefined : vscode.l10n.t("Enter a name.")),
      });
      if (value === undefined) return;
      const name = normalizeSessionName(value);
      if (!name || name === summary.name) return;
      if (!findChatFor(chats, summary.file) && !fs.existsSync(summary.cwd)) {
        // Pi opens a session only in its own working directory.
        void vscode.window.showWarningMessage(
          vscode.l10n.t("Pi cannot open this session because its folder {0} no longer exists.", tildify(summary.cwd)),
        );
        return;
      }
      const outcome = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Renaming the session…") },
        () =>
          renameSession(
            { source: chats, launcher: deps.launcher, logger },
            { file: summary.file, cwd: summary.cwd, name },
          ),
      );
      if (!outcome.ok) {
        if (outcome.via === "chat") {
          logger.warn(`rename through the chat failed: ${outcome.error.code}: ${outcome.error.message}`);
          void vscode.window.showWarningMessage(
            vscode.l10n.t("Could not rename the session: {0}", errorText(outcome.error.code)),
          );
        } else {
          logger.error(`rename through a short-lived Pi failed: ${outcome.error.message}`);
          void vscode.window.showErrorMessage(
            vscode.l10n.t("Could not rename the session: {0}", firstLine(outcome.error.message)),
          );
        }
      }
      await index.refreshFile(summary.file);
    }),

    register(VIEW_COMMANDS.sessionsDelete, async (arg?: unknown) => {
      const summary = await sessionArg(arg);
      if (!summary) return;
      if (findChatFor(chats, summary.file)) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t(
            "This session is open in a chat. Start a new session in that chat or close it, then delete the session.",
          ),
        );
        return;
      }
      if (!exists(summary)) return;
      const trash = vscode.l10n.t("Move to Trash");
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t("Delete the session “{0}”?", sessionLabel(summary)),
        { modal: true, detail: vscode.l10n.t("The session file is moved to the trash: {0}", tildify(summary.file)) },
        trash,
      );
      if (choice !== trash) return;
      // Checked again: a chat may have opened it while the dialog was up.
      if (findChatFor(chats, summary.file)) return;
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(summary.file), { useTrash: true, recursive: false });
        logger.info(`moved session ${summary.file} to the trash`);
      } catch (err) {
        logger.error(
          `could not move ${summary.file} to the trash: ${err instanceof Error ? err.message : String(err)}`,
        );
        void vscode.window.showErrorMessage(
          vscode.l10n.t(
            "Could not move the session to the trash: {0}",
            firstLine(err instanceof Error ? err.message : String(err)),
          ),
        );
      }
      await index.refreshFile(summary.file);
    }),

    register(VIEW_COMMANDS.sessionsRevealFile, async (arg?: unknown) => {
      const summary = await sessionArg(arg);
      if (!summary || !exists(summary)) return;
      await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(summary.file));
    }),

    register(VIEW_COMMANDS.sessionsCopyId, async (arg?: unknown) => {
      const summary = await sessionArg(arg);
      if (!summary) return;
      await vscode.env.clipboard.writeText(summary.id);
      vscode.window.setStatusBarMessage(vscode.l10n.t("Copied the session id {0}.", summary.id), 3_000);
    }),

    // --- Session tree --------------------------------------------------------------------------

    register(VIEW_COMMANDS.treeNavigate, async (arg?: unknown) => {
      const node = entryArg(arg);
      const session = node && focusedSession();
      if (!node || !session) return;
      type Pick = vscode.QuickPickItem & { mode: SummarizeMode };
      const picks: Pick[] = [
        {
          label: vscode.l10n.t("Don't summarize"),
          detail: vscode.l10n.t("Continue from this point. The branch you leave stays in the tree as it is."),
          mode: "none",
        },
        {
          label: vscode.l10n.t("Summarize the branch you leave"),
          detail: vscode.l10n.t("Pi summarizes it, and the summary goes with you."),
          mode: "auto",
        },
        {
          label: vscode.l10n.t("Summarize with instructions…"),
          detail: vscode.l10n.t("Tell Pi what the summary should keep."),
          mode: "custom",
        },
      ];
      const picked = await vscode.window.showQuickPick(picks, {
        title: vscode.l10n.t("Continue from Here"),
        placeHolder: vscode.l10n.t("Summarize the branch you are leaving?"),
      });
      if (!picked) return;
      let instructions: string | undefined;
      if (picked.mode === "custom") {
        instructions = await vscode.window.showInputBox({
          title: vscode.l10n.t("Summary Instructions"),
          prompt: vscode.l10n.t("What should the summary of the branch you leave focus on?"),
          ignoreFocusOut: true,
        });
        if (instructions === undefined) return;
      }
      const result = await safeIntent(session, navigateIntent(node.id, picked.mode, instructions));
      if (report(result, vscode.l10n.t("Moving in the session tree is not available yet."))) void tree.reload();
    }),

    register(VIEW_COMMANDS.treeSetLabel, async (arg?: unknown) => {
      const node = entryArg(arg);
      const session = node && focusedSession();
      if (!node || !session) return;
      const value = await vscode.window.showInputBox({
        title: vscode.l10n.t("Set Label"),
        prompt: vscode.l10n.t("A label for this entry. Leave it empty to remove the label."),
        value: node.label?.label ?? "",
      });
      if (value === undefined) return;
      if (value.trim() === (node.label?.label ?? "")) return;
      const result = await safeIntent(session, labelIntent(node.id, value, session));
      const labeled = report(
        result,
        vscode.l10n.t("Labels are not available yet."),
        vscode.l10n.t("Only messages on the chat's current branch can be labeled from here for now."),
      );
      if (labeled) void tree.reload();
    }),

    register(VIEW_COMMANDS.treeForkFromHere, async (arg?: unknown) => {
      const node = entryArg(arg);
      const session = node && focusedSession();
      if (!node || !session) return;
      const result = await safeIntent(session, forkIntent(node.id, session));
      report(
        result,
        vscode.l10n.t("Forking is not available yet."),
        vscode.l10n.t("Only your messages on the chat's current branch can be forked from here for now."),
      );
    }),

    register(VIEW_COMMANDS.treeSetFilter, async () => {
      const current = tree.filter;
      const picked = await vscode.window.showQuickPick(
        TREE_FILTERS.map((filter) => ({
          label: filterLabel(filter),
          detail: filterDetail(filter),
          ...(filter === current ? { description: vscode.l10n.t("current") } : {}),
          filter,
        })),
        {
          title: vscode.l10n.t("Session Tree Filter"),
          placeHolder: vscode.l10n.t("Which entries should the tree show?"),
        },
      );
      if (picked) tree.setFilter(picked.filter);
    }),

    register(VIEW_COMMANDS.treeRevealCurrent, async () => {
      const node = deps.treeProvider.currentNode();
      if (!node) {
        vscode.window.setStatusBarMessage(vscode.l10n.t("The session tree is empty."), 3_000);
        return;
      }
      await deps.treeView.reveal(node, { select: true, focus: true, expand: true });
    }),
  ];
}
