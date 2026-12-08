import { readySnapshot } from "@shared/protocol/fixtures";
import type { WebMsg } from "@shared/protocol/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isRequestError, RequestError, RequestTracker } from "./requests";
import { createTestPlatform } from "./testing";

function setup() {
  const posted: WebMsg[] = [];
  const tracker = new RequestTracker((message) => posted.push(message), "t");
  const reqIdOf = (index: number) => {
    const message = posted[index];
    if (message?.type !== "intent" || !message.reqId) throw new Error("no request posted");
    return message.reqId;
  };
  return { posted, tracker, reqIdOf };
}

describe("RequestTracker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("posts the intent with a unique reqId and resolves with the matching reply", async () => {
    const { posted, tracker, reqIdOf } = setup();
    const first = tracker.request({ kind: "model.list" });
    const second = tracker.request({ kind: "rows.loadBefore" });
    expect(posted).toHaveLength(2);
    expect(reqIdOf(0)).not.toBe(reqIdOf(1));
    expect(posted[0]).toEqual({ type: "intent", reqId: reqIdOf(0), intent: { kind: "model.list" } });

    // Replies may arrive out of order.
    expect(tracker.settle({ type: "reply", reqId: reqIdOf(1), ok: true, data: { loaded: 60 } })).toBe(true);
    expect(tracker.settle({ type: "reply", reqId: reqIdOf(0), ok: true, data: { models: [] } })).toBe(true);
    await expect(first).resolves.toEqual({ models: [] });
    await expect(second).resolves.toEqual({ loaded: 60 });
    expect(tracker.size).toBe(0);
  });

  it("rejects with a RequestError carrying the host's code", async () => {
    const { tracker, reqIdOf } = setup();
    const promise = tracker.request({ kind: "body.get", key: "body:t1" });
    tracker.settle({ type: "reply", reqId: reqIdOf(0), ok: false, error: { code: "notFound", message: "gone" } });
    const error = await promise.catch((e: unknown) => e);
    expect(isRequestError(error)).toBe(true);
    expect(error).toMatchObject({ code: "notFound", detail: "gone", intentKind: "body.get" });
  });

  it("ignores unknown and late replies", async () => {
    const { tracker, reqIdOf } = setup();
    const promise = tracker.request({ kind: "model.list" });
    expect(tracker.settle({ type: "reply", reqId: "nope", ok: true, data: null })).toBe(false);
    tracker.settle({ type: "reply", reqId: reqIdOf(0), ok: true, data: { models: [] } });
    expect(tracker.settle({ type: "reply", reqId: reqIdOf(0), ok: true, data: { models: [1] } })).toBe(false);
    await expect(promise).resolves.toEqual({ models: [] });
  });

  it("times out after 30 s by default", async () => {
    const { tracker, reqIdOf } = setup();
    const promise = tracker.request({ kind: "model.list" });
    const caught = promise.catch((e: unknown) => e);
    vi.advanceTimersByTime(29_999);
    expect(tracker.size).toBe(1);
    vi.advanceTimersByTime(1);
    const error = await caught;
    expect(error).toBeInstanceOf(RequestError);
    expect((error as RequestError).code).toBe("timeout");
    // A reply after the timeout is ignored.
    expect(tracker.settle({ type: "reply", reqId: reqIdOf(0), ok: true, data: null })).toBe(false);
  });

  // Correctness review F9: these are answered when the command, the compaction or the extension command ends.
  it("never times out intents the host answers when the work is done", async () => {
    const { tracker, reqIdOf } = setup();
    const outcomes: string[] = [];
    const watch = (promise: Promise<unknown>, name: string) =>
      promise.then(
        () => outcomes.push(`${name}:ok`),
        (e: RequestError) => outcomes.push(`${name}:${e.code}`),
      );
    void watch(tracker.request({ kind: "bash", command: "npm test", excludeFromContext: false }), "bash");
    void watch(tracker.request({ kind: "compact" }), "compact");
    void watch(tracker.request({ kind: "slash.run", name: "compact" }), "slash");
    void watch(tracker.request({ kind: "send", text: " /deploy now", delivery: "auto" }), "command");
    // A rewind waits for the user's answer in a modal dialog.
    void watch(tracker.request({ kind: "rewind", rowId: "u1", what: "both" }), "rewind");
    void watch(tracker.request({ kind: "send", text: "hello", delivery: "auto" }), "text");
    void watch(tracker.request({ kind: "slash.run", name: "copy" }), "copy");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(outcomes.sort()).toEqual(["copy:timeout", "text:timeout"]);
    expect(tracker.size).toBe(5);
    tracker.settle({ type: "reply", reqId: reqIdOf(0), ok: true, data: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toContain("bash:ok");
    // An explicit timeout still applies; `null` waits for any request.
    const limited = tracker.request({ kind: "compact" }, { timeoutMs: 100 }).catch((e: RequestError) => e.code);
    const unlimited = tracker.request({ kind: "model.list" }, { timeoutMs: null }).catch((e: RequestError) => e.code);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(limited).resolves.toBe("timeout");
    tracker.dispose();
    await expect(unlimited).resolves.toBe("disposed");
  });

  it("honors a custom timeout and rejects pending requests on dispose", async () => {
    const { tracker } = setup();
    const short = tracker.request({ kind: "model.list" }, { timeoutMs: 100 }).catch((e: RequestError) => e.code);
    const pending = tracker.request({ kind: "rows.loadBefore" }).catch((e: RequestError) => e.code);
    vi.advanceTimersByTime(100);
    await expect(short).resolves.toBe("timeout");
    tracker.dispose();
    await expect(pending).resolves.toBe("disposed");
  });
});

describe("platform.request", () => {
  it("correlates through the host connection and shows a localized toast on failure", async () => {
    const { platform, host } = createTestPlatform(readySnapshot("s1"));
    const ok = platform.request({ kind: "mention.search", query: "auth" });
    const reqId = host.lastIntent("mention.search")?.reqId;
    expect(reqId).toBeDefined();
    host.emit({ type: "reply", reqId: reqId ?? "", ok: true, data: { items: [{ kind: "file", label: "auth.ts" }] } });
    await expect(ok).resolves.toEqual({ items: [{ kind: "file", label: "auth.ts" }] });

    const failing = platform.request({ kind: "rewind", rowId: "u1", what: "code" });
    const failId = host.lastIntent("rewind")?.reqId ?? "";
    host.emit({ type: "reply", reqId: failId, ok: false, error: { code: "busy", message: "RAW-DETAIL-42" } });
    await expect(failing).rejects.toMatchObject({ code: "busy" });
    const toast = platform.toasts.store.getState().toasts.at(-1);
    expect(toast).toMatchObject({ level: "error", title: "Not possible while the agent is running." });
    // The raw message never reaches the UI.
    expect(JSON.stringify(platform.toasts.store.getState().toasts)).not.toContain("RAW-DETAIL-42");
  });

  it("does not toast when asked not to", async () => {
    const { platform, host } = createTestPlatform(readySnapshot("s1"));
    const failing = platform.request({ kind: "body.get", key: "k" }, { toast: false });
    host.emit({
      type: "reply",
      reqId: host.lastIntent("body.get")?.reqId ?? "",
      ok: false,
      error: { code: "failed", message: "x" },
    });
    await expect(failing).rejects.toBeInstanceOf(RequestError);
    expect(platform.toasts.store.getState().toasts).toHaveLength(0);
  });
});
