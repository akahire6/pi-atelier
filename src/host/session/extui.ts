// Extension UI requests that are not bridge traffic: dialogs from other Pi extensions (select / confirm /
// input / editor) as cards in the dock, and the fire-and-forget calls (notify, status, widget, title,
// editor text). Pi never says that a dialog with a timeout closed, so the deadline is kept here. Nor does it say
// that it dropped a dialog because the extension's abort signal fired: after an aborted run, the dialogs that run
// opened are closed here, as Stop closes them.

import type { UiDelta } from "@shared/protocol/delta";
import type { ReplyError } from "@shared/protocol/intents";
import type { UiAction } from "@shared/protocol/messages";
import {
  isUiDialogRequest,
  type RpcExtensionUIRequest,
  type RpcExtensionUIResponse,
  type UiDialogRequest,
} from "@shared/protocol/pi-rpc";
import type { DialogId, ExtDialogVM, ExtUiVM, WidgetVM } from "@shared/protocol/viewmodel";
import type { Logger } from "../ports";
import type { Clock, TimerHandle } from "./clock";

export interface ExtUiDeps {
  clock: Clock;
  logger: Logger;
  apply(deltas: UiDelta[]): void;
  current(): { dialogs: ExtDialogVM[]; ext: ExtUiVM };
  respond(response: RpcExtensionUIResponse): void;
  uiAction(action: UiAction): void;
  /** Number of dialogs that still need an answer changed. */
  onWaitingChanged(count: number): void;
  /** A new dialog is waiting for the user. */
  onDialog?(vm: ExtDialogVM): void;
}

export type DialogResult = { ok: true } | { ok: false; error: ReplyError };

export class ExtUi {
  private readonly timers = new Map<DialogId, TimerHandle>();
  /** A run is active: dialogs that arrive now belong to it. */
  private inRun = false;
  /** Dialogs opened during the current run. */
  private readonly runDialogs = new Set<DialogId>();

  constructor(private readonly deps: ExtUiDeps) {}

  /** Dialogs that can still be answered. */
  get openCount(): number {
    return this.deps.current().dialogs.filter((d) => !d.expired).length;
  }

  handle(request: RpcExtensionUIRequest): void {
    if (isUiDialogRequest(request)) {
      this.addDialog(request);
      return;
    }
    const r = request as RpcExtensionUIRequest & Record<string, unknown>;
    switch (request.method) {
      case "notify": {
        const level = r.notifyType === "warning" || r.notifyType === "error" ? r.notifyType : "info";
        this.deps.uiAction({
          t: "toast",
          toast: {
            level,
            code: "extNotify",
            text: String(r.message ?? ""),
            ...(level !== "info" ? { sticky: true } : {}),
          },
        });
        return;
      }
      case "setStatus": {
        const key = String(r.statusKey ?? "");
        const ext = this.deps.current().ext;
        const statuses = { ...ext.statuses };
        if (typeof r.statusText === "string" && r.statusText !== "") statuses[key] = r.statusText;
        else delete statuses[key];
        this.setExt({ ...ext, statuses });
        return;
      }
      case "setWidget": {
        const key = String(r.widgetKey ?? "");
        const ext = this.deps.current().ext;
        const widgets = ext.widgets.filter((w) => w.key !== key);
        if (Array.isArray(r.widgetLines)) {
          const widget: WidgetVM = {
            key,
            lines: r.widgetLines.map((line) => String(line)),
            placement: r.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor",
          };
          const at = ext.widgets.findIndex((w) => w.key === key);
          if (at === -1) widgets.push(widget);
          else widgets.splice(at, 0, widget);
        }
        this.setExt({ ...ext, widgets });
        return;
      }
      case "setTitle": {
        const ext = this.deps.current().ext;
        const title = typeof r.title === "string" ? r.title : "";
        const next: ExtUiVM = { statuses: ext.statuses, widgets: ext.widgets };
        if (title !== "") next.title = title;
        this.setExt(next);
        return;
      }
      case "set_editor_text":
        this.deps.uiAction({ t: "setDraft", text: String(r.text ?? "") });
        return;
      default:
        this.deps.logger.debug(`ignoring extension UI request ${request.method}`);
    }
  }

  private setExt(ext: ExtUiVM): void {
    this.deps.apply([{ t: "set", key: "ext", value: ext }]);
  }

  private addDialog(request: UiDialogRequest): void {
    const now = this.deps.clock.now();
    const base = { id: request.id, title: request.title, ts: now };
    let vm: ExtDialogVM;
    switch (request.method) {
      case "select":
        vm = { ...base, method: "select", options: request.options.map(String) };
        break;
      case "confirm":
        vm = { ...base, method: "confirm", message: request.message };
        break;
      case "input":
        vm = {
          ...base,
          method: "input",
          ...(request.placeholder !== undefined ? { placeholder: request.placeholder } : {}),
        };
        break;
      case "editor":
        vm = { ...base, method: "editor", ...(request.prefill !== undefined ? { prefill: request.prefill } : {}) };
        break;
    }
    const timeout = "timeout" in request ? request.timeout : undefined;
    if (typeof timeout === "number" && timeout > 0) {
      vm.deadline = now + timeout;
      this.timers.set(
        request.id,
        this.deps.clock.setTimeout(() => this.expire(request.id), timeout),
      );
    }
    if (this.inRun) this.runDialogs.add(request.id);
    const previous = this.deps.current().dialogs;
    const dialogs = previous.filter((d) => d.id !== request.id);
    this.publish([...dialogs, vm]);
    if (dialogs.length === previous.length) this.deps.onDialog?.(vm);
  }

  private expire(id: DialogId): void {
    this.timers.delete(id);
    const dialogs = this.deps.current().dialogs;
    if (!dialogs.some((d) => d.id === id)) return;
    this.publish(dialogs.map((d) => (d.id === id ? { ...d, expired: true } : d)));
  }

  private publish(dialogs: ExtDialogVM[]): void {
    this.deps.apply([{ t: "set", key: "dialogs", value: dialogs }]);
    this.deps.onWaitingChanged(dialogs.filter((d) => !d.expired).length);
  }

  /** Finds an answerable dialog. An expired one is removed (it can only be dismissed). */
  private find(id: DialogId): { dialog: ExtDialogVM } | { error: ReplyError } {
    const dialog = this.deps.current().dialogs.find((d) => d.id === id);
    if (!dialog) return { error: { code: "notFound", message: `dialog ${id} is not open` } };
    if (dialog.expired) {
      this.remove(id);
      return { error: { code: "expired", message: `dialog ${id} timed out` } };
    }
    return { dialog };
  }

  private remove(id: DialogId): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) this.deps.clock.clearTimeout(timer);
    this.timers.delete(id);
    this.publish(this.deps.current().dialogs.filter((d) => d.id !== id));
  }

  answerValue(id: DialogId, value: string): DialogResult {
    const found = this.find(id);
    if ("error" in found) return { ok: false, error: found.error };
    if (found.dialog.method === "confirm") {
      return { ok: false, error: { code: "invalid", message: "confirm dialogs take dialog.confirm" } };
    }
    if (found.dialog.method === "select" && !found.dialog.options.includes(value)) {
      return { ok: false, error: { code: "invalid", message: "value is not one of the options" } };
    }
    this.remove(id);
    this.deps.respond({ type: "extension_ui_response", id, value });
    return { ok: true };
  }

  answerConfirm(id: DialogId, confirmed: boolean): DialogResult {
    const found = this.find(id);
    if ("error" in found) return { ok: false, error: found.error };
    if (found.dialog.method !== "confirm") {
      return { ok: false, error: { code: "invalid", message: "only confirm dialogs take dialog.confirm" } };
    }
    this.remove(id);
    this.deps.respond({ type: "extension_ui_response", id, confirmed });
    return { ok: true };
  }

  /** Dismisses a dialog. An expired one is only removed: Pi already applied its default. */
  cancel(id: DialogId): DialogResult {
    const dialog = this.deps.current().dialogs.find((d) => d.id === id);
    if (!dialog) return { ok: false, error: { code: "notFound", message: `dialog ${id} is not open` } };
    this.remove(id);
    if (!dialog.expired) this.deps.respond({ type: "extension_ui_response", id, cancelled: true });
    return { ok: true };
  }

  /** Cancels every open dialog (before `abort`, which waits for them). */
  cancelAll(): void {
    const dialogs = this.deps.current().dialogs;
    if (dialogs.length === 0) return;
    for (const dialog of dialogs) {
      if (!dialog.expired) this.deps.respond({ type: "extension_ui_response", id: dialog.id, cancelled: true });
    }
    this.clearTimers();
    this.publish([]);
  }

  /** A run started (`agent_start`). */
  runStarted(): void {
    this.inRun = true;
    this.runDialogs.clear();
  }

  /**
   * The run settled. When it was aborted (Stop, or an extension aborting it), Pi has dropped the dialogs that waited
   * on its signal without a word: the ones the run opened are closed with `cancelled`, as Stop does (Pi ignores the
   * answer to a dialog it already dropped). After a run that was not aborted they stay: nothing awaited them, so
   * the extension may still want the answer.
   */
  runEnded(aborted: boolean): void {
    this.inRun = false;
    const opened = new Set(this.runDialogs);
    this.runDialogs.clear();
    if (!aborted || opened.size === 0) return;
    const dialogs = this.deps.current().dialogs;
    const closing = dialogs.filter((dialog) => opened.has(dialog.id));
    if (closing.length === 0) return;
    for (const dialog of closing) {
      const timer = this.timers.get(dialog.id);
      if (timer !== undefined) this.deps.clock.clearTimeout(timer);
      this.timers.delete(dialog.id);
      if (!dialog.expired) this.deps.respond({ type: "extension_ui_response", id: dialog.id, cancelled: true });
    }
    this.publish(dialogs.filter((dialog) => !opened.has(dialog.id)));
  }

  /** The process is gone: nothing can be answered any more. Status and widgets are dropped too. */
  reset(): void {
    this.inRun = false;
    this.runDialogs.clear();
    this.clearTimers();
    const current = this.deps.current();
    if (current.dialogs.length > 0) this.publish([]);
    if (
      Object.keys(current.ext.statuses).length > 0 ||
      current.ext.widgets.length > 0 ||
      current.ext.title !== undefined
    ) {
      this.setExt({ statuses: {}, widgets: [] });
    }
  }

  dispose(): void {
    this.clearTimers();
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) this.deps.clock.clearTimeout(timer);
    this.timers.clear();
  }
}
