// The chat surfaces: the sidebar chat view (secondary side bar on VS Code >= 1.106, activity bar otherwise)
// and chat editor tabs (with a serializer so that they come back after a window reload). Each surface has a
// WebviewLink; the ChatRegistry decides which ChatSession it shows. Also maintains the chat context keys.
//
// Incognito chats (core.md §9.6) are editor tabs of their own view type, which has no serializer and no activation
// event: VS Code keeps neither the tab nor its state, so a window reload closes them. Their title never shows the
// prompt, and their link logs nothing.

import os from "node:os";
import path from "node:path";
import { NS, PRODUCT_NAME } from "@shared/identity";
import type { UiPrefKey } from "@shared/protocol/intents";
import * as vscode from "vscode";
import { showWarningMessage } from "../notifications";
import type { ChatSession, Logger } from "../ports";
import { SILENT_LOGGER } from "../session/incognito";
import { prefLocalIntent, type UiState, WebviewLink, type WebviewLinkOptions, type WebviewPort } from "./link";
import { type ChatRegistry, SIDEBAR_SLOT } from "./registry";
import { type ChatLocationPref, chatInPrimary } from "./settingsMap";
import { renderWebview, type WebviewEnvironment, webviewOptions } from "./webviewContent";

export const VIEW_IDS = { secondary: `${NS}.chat`, primary: `${NS}.chatPrimary` } as const;
export const PANEL_VIEW_TYPE = `${NS}.chatPanel`;
/** Incognito chat tabs: deliberately without a serializer. */
export const INCOGNITO_PANEL_VIEW_TYPE = `${NS}.incognitoPanel`;

export const CONTEXT_KEYS = {
  chatInPrimary: `${NS}.chatInPrimary`,
  /** A chat tab is the active editor, or the sidebar chat is visible (keybindings add focus conditions). */
  chatFocused: `${NS}.chatFocused`,
  approvalPending: `${NS}.approvalPending`,
  hasSession: `${NS}.hasSession`,
  running: `${NS}.running`,
  piFound: `${NS}.piFound`,
} as const;

export interface ChatSurface {
  readonly slot: string;
  readonly kind: "sidebar" | "panel";
  readonly link: WebviewLink;
  readonly visible: boolean;
  /** For a tab: it is the active editor. For the sidebar: it is visible. */
  readonly active: boolean;
  readonly lastActive: number;
  /** The editor column of a chat tab; undefined for the sidebar. */
  readonly viewColumn?: number;
  reveal(preserveFocus: boolean): void;
}

interface MutableSurface extends ChatSurface {
  visible: boolean;
  active: boolean;
  lastActive: number;
  link: WebviewLink;
}

interface SidebarSurface extends MutableSurface {
  readonly viewId: string;
}

export interface ChatHubDeps {
  extensionUri: vscode.Uri;
  extensionVersion: string;
  vscodeVersion: string;
  registry: ChatRegistry;
  logger: Logger;
  readUi(): UiState;
  preferredLocation(): ChatLocationPref;
  setPref(key: UiPrefKey, value: string): Promise<boolean>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function viewPort(view: vscode.WebviewView): WebviewPort {
  return {
    postMessage: (message) => view.webview.postMessage(message),
    onDidReceiveMessage: (listener) => view.webview.onDidReceiveMessage(listener),
    get visible() {
      return view.visible;
    },
    onDidChangeVisibility: (listener) => view.onDidChangeVisibility(() => listener(view.visible)),
  };
}

function panelPort(panel: vscode.WebviewPanel): WebviewPort {
  let last = panel.visible;
  return {
    postMessage: (message) => panel.webview.postMessage(message),
    onDidReceiveMessage: (listener) => panel.webview.onDidReceiveMessage(listener),
    get visible() {
      return panel.visible;
    },
    onDidChangeVisibility: (listener) =>
      panel.onDidChangeViewState(() => {
        if (panel.visible === last) return;
        last = panel.visible;
        listener(last);
      }),
  };
}

/** The working directory of a new chat: the folder of the active editor, the first folder, or the home folder. */
export function defaultCwd(): string {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active && folders.length > 1) {
    const folder = vscode.workspace.getWorkspaceFolder(active);
    if (folder) return folder.uri.fsPath;
  }
  return folders[0]?.uri.fsPath ?? os.homedir();
}

export class ChatHub implements vscode.Disposable {
  private readonly deps: ChatHubDeps;
  private readonly env: WebviewEnvironment;
  private readonly sidebars = new Map<string, SidebarSurface>();
  private readonly panels = new Map<string, MutableSurface>();
  private readonly contextValues = new Map<string, unknown>();
  private readonly sidebarWaiters = new Set<(surface: SidebarSurface) => void>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly localIntent: WebviewLinkOptions["localIntent"];
  private readonly targetListeners = new Set<(session: ChatSession | undefined) => void>();
  private lastTarget: ChatSession | undefined;
  private panelCounter = 0;

  constructor(deps: ChatHubDeps) {
    this.deps = deps;
    this.env = {
      extensionUri: deps.extensionUri,
      extensionVersion: deps.extensionVersion,
      logger: deps.logger,
      readUi: deps.readUi,
    };
    this.localIntent = prefLocalIntent(deps.setPref);
  }

  /** Registers the view providers, the panel serializer and the listeners. */
  register(): this {
    const provider = (viewId: string): vscode.WebviewViewProvider => ({
      resolveWebviewView: (view) => this.resolveSidebar(viewId, view),
    });
    const retain = { webviewOptions: { retainContextWhenHidden: true } };
    this.disposables.push(
      vscode.window.registerWebviewViewProvider(VIEW_IDS.secondary, provider(VIEW_IDS.secondary), retain),
      vscode.window.registerWebviewViewProvider(VIEW_IDS.primary, provider(VIEW_IDS.primary), retain),
      vscode.window.registerWebviewPanelSerializer(PANEL_VIEW_TYPE, {
        deserializeWebviewPanel: async (panel, state: unknown) => this.restorePanel(panel, state),
      }),
      vscode.window.onDidChangeActiveColorTheme(() => this.refreshUi()),
    );
    const offRegistry = this.deps.registry.onDidChange(() => this.updateContext());
    this.disposables.push({ dispose: offRegistry });
    this.updateLocationContext();
    this.updateContext();
    return this;
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    for (const surface of [...this.sidebars.values(), ...this.panels.values()]) surface.link.dispose();
    this.sidebars.clear();
    this.panels.clear();
  }

  // --- surfaces ----------------------------------------------------------------------------------

  /** The chat that commands act on: the active chat tab, else the visible sidebar chat, else the last used one. */
  target(): ChatSurface | undefined {
    const panels = [...this.panels.values()];
    const active = panels.find((panel) => panel.active);
    if (active) return active;
    const sidebar = this.sidebarSurface();
    if (sidebar?.visible) return sidebar;
    return [...panels, ...(sidebar ? [sidebar] : [])]
      .filter((surface) => surface.link.session)
      .sort((a, b) => b.lastActive - a.lastActive)[0];
  }

  /** Every surface that currently shows a chat. */
  surfaces(): ChatSurface[] {
    return [...this.panels.values(), ...this.sidebars.values()].filter((surface) => surface.link.session);
  }

  /** The sidebar view that holds the sidebar chat (or the last one resolved). */
  sidebarSurface(): ChatSurface | undefined {
    const views = [...this.sidebars.values()];
    return views.find((view) => view.link.session) ?? views.sort((a, b) => b.lastActive - a.lastActive)[0];
  }

  get chatInPrimary(): boolean {
    return chatInPrimary(this.deps.vscodeVersion, this.deps.preferredLocation());
  }

  /** Shows the sidebar chat, resolving the view if needed. */
  async revealSidebar(preserveFocus = false): Promise<ChatSurface | undefined> {
    const viewId = this.chatInPrimary ? VIEW_IDS.primary : VIEW_IDS.secondary;
    const existing = this.sidebars.get(viewId);
    if (existing) {
      existing.reveal(preserveFocus);
      return existing;
    }
    const resolved = new Promise<SidebarSurface | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.sidebarWaiters.delete(done);
        resolve(undefined);
      }, 5_000);
      const done = (surface: SidebarSurface) => {
        if (surface.viewId !== viewId) return;
        clearTimeout(timer);
        this.sidebarWaiters.delete(done);
        resolve(surface);
      };
      this.sidebarWaiters.add(done);
    });
    await vscode.commands.executeCommand(`${viewId}.focus`);
    return this.sidebars.get(viewId) ?? (await resolved);
  }

  /** Reveals the chat with this session key (a notification's "Show"), or the chat commands act on. */
  async revealChat(sessionKey: string): Promise<void> {
    const surface = this.surfaces().find((s) => s.link.session?.key === sessionKey);
    if (surface) surface.reveal(false);
    else await this.ensureChat();
  }

  /** Reveals the chat that commands act on, or opens one where the user prefers it. */
  async ensureChat(): Promise<ChatSurface | undefined> {
    const target = this.target();
    if (target) {
      target.reveal(false);
      return target;
    }
    if (this.deps.preferredLocation() === "editor") return this.openPanel();
    return this.revealSidebar();
  }

  /**
   * Opens a new chat in an editor tab (resuming `options.sessionFile` when given). `incognito`: an incognito chat, in a
   * tab VS Code does not restore.
   */
  openPanel(options: { cwd?: string; sessionFile?: string; incognito?: boolean } = {}): ChatSurface {
    const incognito = options.incognito === true && options.sessionFile === undefined;
    const panel = vscode.window.createWebviewPanel(
      incognito ? INCOGNITO_PANEL_VIEW_TYPE : PANEL_VIEW_TYPE,
      incognito ? incognitoTitle() : PRODUCT_NAME,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { ...webviewOptions(this.deps.extensionUri), retainContextWhenHidden: true, enableFindWidget: true },
    );
    const surface = this.setupPanel(panel, undefined, incognito);
    surface.link.bind(
      this.deps.registry.acquire(surface.slot, {
        cwd: options.cwd ?? defaultCwd(),
        ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
        ...(incognito ? { incognito: true } : {}),
      }),
    );
    return surface;
  }

  /** The surface whose chat shows this session file (from its snapshot, or its record while it is cold). */
  surfaceShowing(file: string): ChatSurface | undefined {
    const wanted = path.resolve(file);
    return this.surfaces().find((surface) => {
      const session = surface.link.session;
      if (!session) return false;
      const shown = safeSnapshot(session)?.session?.file ?? this.deps.registry.record(session.key)?.sessionFile;
      return shown !== undefined && path.resolve(shown) === wanted;
    });
  }

  /**
   * Shows a session file in a chat. A chat that already has it open is revealed; otherwise the session is resumed
   * in the sidebar chat (asking first when that chat is working) or in a new editor tab.
   * Resolves undefined when the user cancelled or the sidebar could not be shown.
   */
  async openSession(request: {
    file: string;
    cwd: string;
    where: "sidebar" | "panel";
  }): Promise<ChatSurface | undefined> {
    const shown = this.surfaceShowing(request.file);
    if (shown) {
      shown.reveal(false);
      return shown;
    }
    if (request.where === "panel") return this.openPanel({ cwd: request.cwd, sessionFile: request.file });
    const target = this.sidebarSurface() ?? (await this.revealSidebar());
    if (!target) return undefined;
    const current = target.link.session;
    if (current?.busy) {
      const stop = vscode.l10n.t("Stop and Open");
      const choice = await showWarningMessage(
        vscode.l10n.t("The agent is still working in the side bar chat. Stop it and open the other session there?"),
        { modal: true },
        stop,
      );
      if (choice !== stop) return undefined;
    }
    const session = this.deps.registry.replace(target.slot, request.cwd, { sessionFile: request.file });
    target.link.bind(session);
    target.reveal(false);
    return target;
  }

  /** Fires when the chat that commands act on (the focused chat) becomes another chat, or none. */
  onDidChangeTarget(listener: (session: ChatSession | undefined) => void): vscode.Disposable {
    this.targetListeners.add(listener);
    return { dispose: () => this.targetListeners.delete(listener) };
  }

  /**
   * Starts a new session in a new editor tab, in the folder of `from` (or of the chat commands act on). The chat it
   * was started from keeps its session, so nothing has to be stopped.
   */
  newSession(from: ChatSurface | undefined = this.target()): ChatSurface {
    const cwd = from?.link.session?.cwd;
    const surface = this.openPanel(cwd ? { cwd } : {});
    surface.link.ui({ t: "focusInput" });
    return surface;
  }

  /** Starts an incognito chat in a new editor tab, in the folder of `from` (or of the chat commands act on). */
  newIncognitoSession(from: ChatSurface | undefined = this.target()): ChatSurface {
    const cwd = from?.link.session?.cwd;
    const surface = this.openPanel({ ...(cwd ? { cwd } : {}), incognito: true });
    surface.link.ui({ t: "focusInput" });
    return surface;
  }

  /** Sends changed settings and theme to every webview. */
  refreshUi(): void {
    for (const surface of [...this.sidebars.values(), ...this.panels.values()]) surface.link.refreshUi();
  }

  // --- context keys ------------------------------------------------------------------------------

  updateLocationContext(): void {
    this.setContext(CONTEXT_KEYS.chatInPrimary, this.chatInPrimary);
  }

  setContext(key: string, value: unknown): void {
    if (this.contextValues.get(key) === value) return;
    this.contextValues.set(key, value);
    void vscode.commands.executeCommand("setContext", key, value);
  }

  updateContext(): void {
    const target = this.target();
    const session = target?.link.session;
    const snapshot = session ? safeSnapshot(session) : undefined;
    const shown =
      [...this.panels.values()].some((panel) => panel.active) || [...this.sidebars.values()].some((v) => v.visible);
    const pending = this.surfaces().some(
      (surface) =>
        (surface.visible || surface === target) && (safeSnapshot(surface.link.session)?.approvals.length ?? 0) > 0,
    );
    this.setContext(CONTEXT_KEYS.chatFocused, shown);
    this.setContext(CONTEXT_KEYS.hasSession, Boolean(snapshot?.session));
    this.setContext(CONTEXT_KEYS.running, Boolean(session?.busy));
    this.setContext(CONTEXT_KEYS.approvalPending, pending);
    if (session !== this.lastTarget) {
      this.lastTarget = session;
      for (const listener of [...this.targetListeners]) {
        try {
          listener(session);
        } catch (err) {
          this.deps.logger.error(`focused chat listener failed: ${errorMessage(err)}`);
        }
      }
    }
  }

  // --- internals ---------------------------------------------------------------------------------

  private createLink(
    port: WebviewPort,
    rendered: UiState,
    name: string,
    extra: Pick<WebviewLinkOptions, "onTitle" | "onUnboundReady">,
    incognito = false,
  ): WebviewLink {
    return new WebviewLink({
      port,
      logger: incognito ? SILENT_LOGGER : this.deps.logger,
      readUi: this.deps.readUi,
      rendered,
      name,
      ...(this.localIntent ? { localIntent: this.localIntent } : {}),
      ...extra,
    });
  }

  private resolveSidebar(viewId: string, view: vscode.WebviewView): void {
    view.webview.options = webviewOptions(this.deps.extensionUri);
    const rendered = renderWebview(view.webview, this.env, "chat", "sidebar");
    const surface: SidebarSurface = {
      slot: SIDEBAR_SLOT,
      kind: "sidebar",
      viewId,
      visible: view.visible,
      active: view.visible,
      lastActive: Date.now(),
      link: undefined as unknown as WebviewLink,
      reveal: (preserveFocus) => view.show(preserveFocus),
    };
    surface.link = this.createLink(viewPort(view), rendered, viewId, {
      onTitle: (title) => {
        view.description = title;
      },
    });
    this.sidebars.set(viewId, surface);
    const subscriptions = [
      view.onDidChangeVisibility(() => {
        surface.visible = view.visible;
        surface.active = view.visible;
        if (view.visible) {
          surface.lastActive = Date.now();
          this.claimSidebar(surface);
        }
        this.updateContext();
      }),
      view.onDidDispose(() => {
        for (const subscription of subscriptions) subscription.dispose();
        surface.link.dispose();
        if (this.sidebars.get(viewId) === surface) this.sidebars.delete(viewId);
        this.updateContext();
      }),
    ];
    this.claimSidebar(surface);
    for (const waiter of [...this.sidebarWaiters]) waiter(surface);
    this.updateContext();
  }

  /** Moves the sidebar chat to this view (only one view shows it; both exist briefly when the location changes). */
  private claimSidebar(surface: SidebarSurface): void {
    if (surface.link.session) return;
    for (const other of this.sidebars.values()) if (other !== surface) other.link.bind(undefined);
    try {
      surface.link.bind(this.deps.registry.acquire(SIDEBAR_SLOT, { cwd: defaultCwd() }));
    } catch (err) {
      this.deps.logger.error(`could not start the sidebar chat: ${errorMessage(err)}`);
    }
  }

  private restorePanel(panel: vscode.WebviewPanel, state: unknown): void {
    panel.webview.options = webviewOptions(this.deps.extensionUri);
    const hint =
      state !== null && typeof state === "object" && typeof (state as { sessionKey?: unknown }).sessionKey === "string"
        ? (state as { sessionKey: string }).sessionKey
        : undefined;
    this.setupPanel(panel, hint);
  }

  private setupPanel(panel: vscode.WebviewPanel, restoreHint: string | undefined, incognito = false): MutableSurface {
    const slot = `panel:${++this.panelCounter}`;
    const rendered = renderWebview(panel.webview, this.env, "chat", "editor", incognito ? { incognito } : {});
    const surface: MutableSurface = {
      slot,
      kind: "panel",
      visible: panel.visible,
      active: panel.active,
      lastActive: Date.now(),
      link: undefined as unknown as WebviewLink,
      get viewColumn() {
        return panel.viewColumn;
      },
      reveal: (preserveFocus) => panel.reveal(panel.viewColumn, preserveFocus),
    };
    surface.link = this.createLink(
      panelPort(panel),
      rendered,
      slot,
      incognito
        ? // The tab title (and so the window title) never shows the incognito chat's prompt.
          { onTitle: () => {} }
        : {
            onTitle: (title) => {
              panel.title = title || PRODUCT_NAME;
            },
            // A restored tab: its webview names the chat it showed before the reload.
            onUnboundReady: ({ sessionKey }) => {
              try {
                const restoreKey = sessionKey ?? restoreHint;
                surface.link.bind(
                  this.deps.registry.acquire(slot, { cwd: defaultCwd(), ...(restoreKey ? { restoreKey } : {}) }),
                );
              } catch (err) {
                this.deps.logger.error(`could not restore the chat in ${slot}: ${errorMessage(err)}`);
              }
            },
          },
      incognito,
    );
    this.panels.set(slot, surface);
    const subscriptions = [
      panel.onDidChangeViewState(() => {
        surface.visible = panel.visible;
        surface.active = panel.active;
        if (panel.active) surface.lastActive = Date.now();
        this.updateContext();
      }),
      panel.onDidDispose(() => {
        for (const subscription of subscriptions) subscription.dispose();
        surface.link.dispose();
        this.panels.delete(slot);
        void this.deps.registry.release(slot);
        this.updateContext();
      }),
    ];
    this.updateContext();
    return surface;
  }
}

/** The fixed title of an incognito chat tab. */
export function incognitoTitle(): string {
  return vscode.l10n.t("Incognito chat");
}

function safeSnapshot(session: ChatSession | undefined): ReturnType<ChatSession["snapshot"]> | undefined {
  if (!session) return undefined;
  try {
    return session.snapshot();
  } catch {
    return undefined;
  }
}
