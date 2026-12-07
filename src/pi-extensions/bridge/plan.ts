// Plan mode, bridge side (docs/design/core.md section 8).
//
// The restriction itself is the host's: the approval engine denies writes while the bridge keeps gating.
// The bridge only tells the model, and does it visibly: one custom message with `display: true` on the
// first run after plan mode was entered, and one when it was left. Whether a notice is due is derived from
// the current branch, so it survives a restart and follows branch changes. Nothing is hidden and no
// earlier context is edited.

/** `customType` of the plan notices. */
export const PLAN_MESSAGE_TYPE = "pia-plan";

export const PLAN_ENTER_TEXT =
  "Plan mode is on. Explore and read as much as you need, but do not change files or run commands that " +
  "modify anything: such calls will be rejected. If you need answers from the user before you can plan, ask " +
  "your questions and end your turn: the user answers in the next message. When you are ready, present your " +
  "plan as a numbered list and wait for the user to approve it.";

export const PLAN_LEAVE_TEXT =
  "Plan mode is off. You may change files and run commands again, subject to the user's approval settings.";

export interface PlanNotice {
  customType: string;
  content: string;
  display: true;
  details: { active: boolean };
}

interface EntryLike {
  type?: unknown;
  customType?: unknown;
  details?: unknown;
}

/** State announced by the most recent plan notice on the branch, or undefined when there is none. */
export function announcedPlanState(branch: readonly unknown[]): boolean | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as EntryLike | null | undefined;
    if (entry?.type !== "custom_message" || entry.customType !== PLAN_MESSAGE_TYPE) continue;
    const active = (entry.details as { active?: unknown } | undefined)?.active;
    if (typeof active === "boolean") return active;
  }
  return undefined;
}

/** The notice to add before this run, if the model has not been told the current state yet. */
export function planNoticeFor(active: boolean, branch: readonly unknown[]): PlanNotice | undefined {
  const announced = announcedPlanState(branch);
  if (active && announced !== true) {
    return { customType: PLAN_MESSAGE_TYPE, content: PLAN_ENTER_TEXT, display: true, details: { active: true } };
  }
  if (!active && announced === true) {
    return { customType: PLAN_MESSAGE_TYPE, content: PLAN_LEAVE_TEXT, display: true, details: { active: false } };
  }
  return undefined;
}

/** Active tools while write tools are hidden. */
export function withoutWriteTools(active: readonly string[]): string[] {
  return active.filter((name) => name !== "edit" && name !== "write");
}
