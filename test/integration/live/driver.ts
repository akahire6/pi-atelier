// Helpers of the live suite: the live configuration, a turn driver that answers approvals as they come, and the
// report written at the end (what each scenario saw: tools, approvals, speed, the model's answer).
import fs from "node:fs";
import path from "node:path";
import type { ApprovalDecision, Intent, SendDelivery } from "@shared/protocol/intents";
import type {
  ApprovalVM,
  AssistantRowVM,
  ChatSnapshot,
  ResultBlock,
  RowVM,
  ToolCallVM,
} from "@shared/protocol/viewmodel";
import type { ChatSession } from "../../../src/host/ports";
import { sleep } from "../env";

export const LIVE = {
  url: process.env.PIA_LIVE_URL || "http://127.0.0.1:8001",
  keyFile: process.env.PIA_LIVE_KEY_FILE || "",
  braveKeyFile: process.env.PIA_LIVE_BRAVE_KEY_FILE || "",
  report: process.env.PIA_LIVE_REPORT || "",
};

export function readKey(file: string): string | undefined {
  if (!file) return undefined;
  const value = fs.readFileSync(file, "utf8").trim();
  return value === "" ? undefined : value;
}

// --- report --------------------------------------------------------------------------------------------

export interface ScenarioReport {
  name: string;
  ok?: boolean;
  durationMs?: number;
  /** Tool calls in order: `name phase` (and the title). */
  tools: string[];
  /** Approvals the dock showed, with the answer given. */
  approvals: string[];
  /** Things worth a human look that are not failures (the model did something unexpected, a soft check). */
  notes: string[];
  answer?: string;
  ttftMs?: number;
  tokPerSec?: number;
  thinking?: { chars: number; ms?: number };
  usage?: { input: number; output: number };
  screenshots: string[];
  error?: string;
}

export const report: { startedAt: string; server: Record<string, unknown>; scenarios: ScenarioReport[] } = {
  startedAt: new Date().toISOString(),
  server: {},
  scenarios: [],
};

export function scenario(name: string): ScenarioReport {
  const entry: ScenarioReport = { name, tools: [], approvals: [], notes: [], screenshots: [] };
  report.scenarios.push(entry);
  return entry;
}

export function writeReport(): string | undefined {
  if (!LIVE.report) return undefined;
  fs.mkdirSync(path.dirname(LIVE.report), { recursive: true });
  fs.writeFileSync(LIVE.report, `${JSON.stringify(report, null, 2)}\n`);
  return LIVE.report;
}

export function shotPath(name: string): string | undefined {
  if (!LIVE.report) return undefined;
  const dir = path.join(path.dirname(LIVE.report), "live-shots");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

// --- snapshot helpers ----------------------------------------------------------------------------------

export function assistantRows(rows: readonly RowVM[]): AssistantRowVM[] {
  return rows.filter((row): row is AssistantRowVM => row.kind === "assistant");
}

export function answerText(rows: readonly RowVM[]): string {
  return assistantRows(rows)
    .flatMap((row) => row.blocks)
    .map((block) => (block.kind === "text" ? block.text : ""))
    .filter((text) => text.trim() !== "")
    .join("\n");
}

export function toolCalls(rows: readonly RowVM[]): ToolCallVM[] {
  return assistantRows(rows).flatMap((row) =>
    row.blocks.flatMap((block) => (block.kind === "tool" ? [block.call] : [])),
  );
}

export function thinkingOf(rows: readonly RowVM[]): { chars: number; ms?: number } | undefined {
  const blocks = assistantRows(rows).flatMap((row) => row.blocks.filter((block) => block.kind === "thinking"));
  if (blocks.length === 0) return undefined;
  const ms = blocks.reduce((sum, block) => sum + (block.kind === "thinking" ? (block.ms ?? 0) : 0), 0);
  return { chars: blocks.reduce((sum, block) => sum + (block.kind === "thinking" ? block.text.length : 0), 0), ms };
}

/** The text of a tool result, fetching deferred bodies from the host. */
export async function resultText(chat: ChatSession, call: ToolCallVM): Promise<string> {
  const body = call.result?.body;
  if (!body) return "";
  let blocks: ResultBlock[];
  if ("inline" in body) blocks = body.inline;
  else {
    const fetched = await chat.handleIntent({ kind: "body.get", key: body.deferred.key });
    blocks = fetched.ok ? (fetched.data as { blocks: ResultBlock[] }).blocks : [];
  }
  return blocks
    .map((block) => (block.t === "text" ? block.text : block.t === "json" ? JSON.stringify(block.value) : ""))
    .join("\n");
}

export async function intent(chat: ChatSession, value: Intent): Promise<unknown> {
  const result = await chat.handleIntent(value);
  if (!result.ok) throw new Error(`${value.kind} failed: ${JSON.stringify(result)}`);
  return (result as { data?: unknown }).data;
}

// --- turns ---------------------------------------------------------------------------------------------

export interface Answer {
  decision: ApprovalDecision;
  feedback?: string;
}

export interface TurnOptions {
  delivery?: SendDelivery;
  /** Called once for each approval (and again if its proposal is recomputed). Default: allow. */
  onApproval?: (approval: ApprovalVM, snapshot: ChatSnapshot) => Answer | Promise<Answer>;
  timeoutMs?: number;
  /** Called on every poll while the run is going (to stop it, queue a message, take a screenshot…). */
  onPoll?: (snapshot: ChatSnapshot) => void | Promise<void>;
}

export interface TurnResult {
  rows: RowVM[];
  approvals: { approval: ApprovalVM; answer: Answer }[];
  snapshot: ChatSnapshot;
  durationMs: number;
}

/** Waits for the chat to be idle (no run, no approvals, no queue) for `quietMs` in a row. */
export async function settle(
  chat: ChatSession,
  options: Pick<TurnOptions, "onApproval" | "onPoll" | "timeoutMs"> & { quietMs?: number; since?: number } = {},
): Promise<{ snapshot: ChatSnapshot; approvals: TurnResult["approvals"] }> {
  const deadline = Date.now() + (options.timeoutMs ?? 480_000);
  const quietMs = options.quietMs ?? 1_500;
  const answered = new Set<string>();
  const approvals: TurnResult["approvals"] = [];
  let idleSince: number | undefined;
  let busySeen = false;
  while (Date.now() < deadline) {
    const snapshot = chat.snapshot();
    for (const approval of snapshot.approvals) {
      const key = `${approval.id}#${approval.rev}`;
      if (answered.has(key) || approval.stale) continue;
      answered.add(key);
      const answer = (await options.onApproval?.(approval, snapshot)) ?? { decision: "allow" as const };
      approvals.push({ approval, answer });
      const resolved = await chat.handleIntent({
        kind: "approval.resolve",
        id: approval.id,
        decision: answer.decision,
        ...(answer.feedback ? { feedback: answer.feedback } : {}),
      });
      if (!resolved.ok) throw new Error(`approval.resolve failed: ${JSON.stringify(resolved)}`);
    }
    await options.onPoll?.(snapshot);
    const queued = snapshot.queue.steering.length + snapshot.queue.followUp.length;
    const idle = snapshot.run.phase === "idle" && snapshot.approvals.length === 0 && queued === 0;
    if (!idle) busySeen = true;
    if (idle && (busySeen || options.since === undefined || Date.now() - options.since > 5_000)) {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= quietMs) return { snapshot, approvals };
    } else idleSince = undefined;
    await sleep(100);
  }
  const snapshot = chat.snapshot();
  throw new Error(
    `the run did not settle in time: phase ${snapshot.run.phase}, approvals ${snapshot.approvals.length}, ` +
      `last row ${JSON.stringify(snapshot.rows.at(-1))?.slice(0, 400)}`,
  );
}

/** Sends `text` and drives the run to its end, answering approvals with `onApproval`. */
export async function turn(chat: ChatSession, text: string, options: TurnOptions = {}): Promise<TurnResult> {
  const started = Date.now();
  const before = new Set(chat.snapshot().rows.map((row) => row.id));
  const sent = await chat.handleIntent({ kind: "send", text, delivery: options.delivery ?? "auto" });
  if (!sent.ok) throw new Error(`send failed: ${JSON.stringify(sent)}`);
  const { snapshot, approvals } = await settle(chat, { ...options, since: started });
  return {
    rows: snapshot.rows.filter((row) => !before.has(row.id)),
    approvals,
    snapshot,
    durationMs: Date.now() - started,
  };
}

/** Fills the report entry with what a turn produced. */
export function record(entry: ScenarioReport, result: TurnResult): void {
  entry.durationMs = (entry.durationMs ?? 0) + result.durationMs;
  for (const call of toolCalls(result.rows)) entry.tools.push(`${call.name} ${call.phase} ${call.title}`.trim());
  for (const { approval, answer } of result.approvals) {
    entry.approvals.push(
      `${approval.kind} ${approval.title} → ${answer.decision}${answer.feedback ? ` ("${answer.feedback}")` : ""}`,
    );
  }
  const answer = answerText(result.rows);
  if (answer) entry.answer = answer.length > 1_200 ? `${answer.slice(0, 1_200)}…` : answer;
  const last = assistantRows(result.rows).at(-1);
  if (result.snapshot.run.ttftMs !== undefined) entry.ttftMs = result.snapshot.run.ttftMs;
  if (result.snapshot.run.tokPerSec !== undefined) entry.tokPerSec = Math.round(result.snapshot.run.tokPerSec);
  const thinking = thinkingOf(result.rows);
  if (thinking) entry.thinking = thinking;
  const usage = assistantRows(result.rows).reduce(
    (sum, row) => ({ input: sum.input + (row.usage?.input ?? 0), output: sum.output + (row.usage?.output ?? 0) }),
    { input: 0, output: 0 },
  );
  if (usage.output > 0) entry.usage = usage;
  if (last?.status === "error") entry.notes.push(`the last answer ended in an error: ${last.error ?? ""}`);
}

export const JAPANESE = /[぀-ヿ一-鿿]/;
