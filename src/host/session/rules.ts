// Approval rules by scope (docs/design/core.md §5.3):
//   session    in memory, gone with the chat
//   workspace  `workspaceStorage` (VS Code `workspaceState`, never a file in the repository); read and written
//              only while the workspace is trusted
//   user       `userStorage` (VS Code `globalState`)
// Both stores use the one key `APPROVAL_RULES_KEY` (`approval.rules.v1`) holding an `ApprovalRule[]`. Stored
// values are written by other code too (the settings view), so they are validated on every read.
//
// An incognito chat (core.md §9.6) keeps every rule it adds for the session only: a workspace or user rule would
// write its command or path into VS Code's state database, which outlives the chat. It still applies the rules
// stored by others.

import type { ApprovalRule, RuleScope } from "@shared/approval";
import { APPROVAL_RULES_KEY, type KeyValueStore, type Logger } from "../ports";

export { APPROVAL_RULES_KEY };

export interface RuleStoreDeps {
  workspace: KeyValueStore;
  user: KeyValueStore;
  workspaceTrusted(): boolean;
  logger: Logger;
  /** An incognito chat: rules added here are kept for the session only, never stored. */
  sessionOnly?: boolean;
}

export type AddRuleResult = { ok: true } | { ok: false; reason: "untrusted" | "failed" };

const MATCH_KINDS = new Set(["tool", "bashExact", "bashPrefix", "path", "mcpServer", "mcpTool", "webDomain"]);

/** Validates rules read from storage: keeps well-formed entries of `scope` and drops everything else. */
export function parseStoredRules(value: unknown, scope: "workspace" | "user"): ApprovalRule[] {
  if (!Array.isArray(value)) return [];
  const out: ApprovalRule[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") continue;
    const rule = item as Record<string, unknown>;
    const match = rule.match as Record<string, unknown> | null | undefined;
    if (
      typeof rule.id !== "string" ||
      rule.scope !== scope ||
      (rule.effect !== "allow" && rule.effect !== "deny") ||
      match === null ||
      typeof match !== "object" ||
      typeof match.kind !== "string" ||
      !MATCH_KINDS.has(match.kind)
    ) {
      continue;
    }
    out.push(item as ApprovalRule);
  }
  return out;
}

export class RuleStore {
  private session: ApprovalRule[] = [];

  constructor(private readonly deps: RuleStoreDeps) {}

  /** Every rule that applies now: session, then workspace (only while trusted), then user. */
  all(): ApprovalRule[] {
    return [...this.session, ...this.read("workspace"), ...this.read("user")];
  }

  /**
   * Adds a rule to its scope. Workspace rules are refused while the workspace is not trusted. In an incognito chat
   * every rule is kept for the session only.
   */
  async add(rule: ApprovalRule): Promise<AddRuleResult> {
    if (rule.scope === "session" || this.deps.sessionOnly) {
      this.session.push(rule.scope === "session" ? rule : { ...rule, scope: "session" });
      return { ok: true };
    }
    if (rule.scope === "workspace" && !this.deps.workspaceTrusted()) return { ok: false, reason: "untrusted" };
    const store = this.store(rule.scope);
    try {
      const current = parseStoredRules(store.get<unknown>(APPROVAL_RULES_KEY), rule.scope);
      await store.set(APPROVAL_RULES_KEY, [...current.filter((r) => r.id !== rule.id), rule]);
      return { ok: true };
    } catch (error) {
      this.deps.logger.warn(`saving a ${rule.scope} approval rule failed`, error);
      return { ok: false, reason: "failed" };
    }
  }

  /** Forgets the session rules (another session was loaded into the process). */
  clearSession(): void {
    this.session = [];
  }

  sessionRules(): readonly ApprovalRule[] {
    return this.session;
  }

  private read(scope: Exclude<RuleScope, "session">): ApprovalRule[] {
    if (scope === "workspace" && !this.deps.workspaceTrusted()) return [];
    try {
      return parseStoredRules(this.store(scope).get<unknown>(APPROVAL_RULES_KEY), scope);
    } catch (error) {
      this.deps.logger.warn(`reading ${scope} approval rules failed`, error);
      return [];
    }
  }

  private store(scope: Exclude<RuleScope, "session">): KeyValueStore {
    return scope === "workspace" ? this.deps.workspace : this.deps.user;
  }
}
