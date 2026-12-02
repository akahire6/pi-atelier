// Lane 8's public surface (design §18): the shell imports these. `ApprovalDock.tsx` re-exports the same names for the
// imports lane 4's shell already has.

export { ApprovalDock } from "./ApprovalDock";
export { ModePicker } from "./ModePicker";
export { AnsiText, StatusStrip, Widgets } from "./Widgets";
