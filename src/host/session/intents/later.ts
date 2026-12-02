// Intents that belong to later waves. Each answers `failed` with a clear message; replacing an entry here (or
// adding a module that provides it) is all it takes to implement one.

import type { IntentKind } from "@shared/protocol/intents";
import { fail, type HandlerTable } from "./context";

export const LATER_INTENTS = [
  "rewind",
  "fork",
  "branch.switch",
  "tree.navigate",
  "label.set",
  "mention.search",
  "attach.add",
  "attach.addImage",
  "attach.set",
  "attach.remove",
  "plan.resolve",
  "approval.openDiff",
  "open.diff",
  "dialog.openInEditor",
  "pref.set",
] as const satisfies readonly IntentKind[];

type LaterKind = (typeof LATER_INTENTS)[number];

const notYet = (kind: IntentKind) => () => fail(`failed`, `${kind} is not available yet`);

export const laterHandlers = Object.fromEntries(LATER_INTENTS.map((kind) => [kind, notYet(kind)])) as unknown as Pick<
  HandlerTable,
  LaterKind
>;
