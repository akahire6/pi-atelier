// Pure helpers for the approval dock: rule text, which rules can be offered, similar approvals, selection.

import type { ApprovalVM, SuggestedRuleVM } from "@shared/protocol/viewmodel";

/**
 * The exact text of a rule as the host stores it: `<tool>: <pattern>` (`edit: src/**`, `bash: npm test`), or just the
 * tool when the rule matches any call of it. Raw data, never translated.
 */
export function ruleText(rule: SuggestedRuleVM): string {
  return rule.pattern === undefined || rule.pattern === "" ? rule.tool : `${rule.tool}: ${rule.pattern}`;
}

/**
 * Rules the dock may offer. Workspace rules apply only while the workspace is trusted (core §5.3): in an untrusted
 * workspace they would not persist, so they are hidden.
 */
export function offeredRules(rules: readonly SuggestedRuleVM[], workspaceTrusted: boolean): SuggestedRuleVM[] {
  return workspaceTrusted ? [...rules] : rules.filter((rule) => rule.scope !== "workspace");
}

/** The rule the `2` key adds: the user's choice while it is still offered, else the first offered rule. */
export function chosenRule(
  offered: readonly SuggestedRuleVM[],
  chosenId: string | undefined,
): SuggestedRuleVM | undefined {
  return offered.find((rule) => rule.id === chosenId) ?? offered[0];
}

/** Pending approvals that a `similar: true` decision also resolves (same kind), the given one included. */
export function similarApprovals(approvals: readonly ApprovalVM[], current: ApprovalVM): ApprovalVM[] {
  return approvals.filter((approval) => approval.kind === current.kind);
}

/**
 * The approval the dock shows: the selected one while it is pending; otherwise the one now at the position the
 * previous selection had (so resolving 1/3 shows the next one, not the first), clamped to the list.
 */
export function currentApproval(
  approvals: readonly ApprovalVM[],
  selectedId: string | null,
  lastIndex: number,
): { approval: ApprovalVM; index: number } | null {
  if (approvals.length === 0) return null;
  const selected = selectedId === null ? -1 : approvals.findIndex((approval) => approval.id === selectedId);
  const index = selected !== -1 ? selected : Math.min(Math.max(lastIndex, 0), approvals.length - 1);
  const approval = approvals[index];
  return approval ? { approval, index } : null;
}

/** Index after moving by `step`, wrapping around. */
export function stepIndex(index: number, step: 1 | -1, count: number): number {
  if (count <= 0) return 0;
  return (index + step + count) % count;
}
