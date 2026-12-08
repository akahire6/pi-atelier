// Public surface of lane 6 (tool cards). Other lanes import only from here.
//
//   <ToolCard call={call} rowId={rowId} density={density} />           one call (prop contract in ./ToolCard.tsx)
//   <ToolGroup items={[{ call, rowId }]} density groupKey />           a turn's calls with the focus folding
//   <DiffView diff={diff} onOpen={…} />                                 the light unified diff (approvals may reuse it)
//   <Terminal text label follow />                                     ANSI output (widgets may reuse it)

export { type AnsiLine, type AnsiSegment, parseAnsi, stripAnsi } from "./ansi";
export { DiffView, type DiffViewProps } from "./DiffView";
export { defaultOpen, isPinnedInFocus, summarizeCalls, type ToolSummary } from "./density";
export { codemodeScript, diffSummaryText, headerMeta } from "./labels";
export { cardFor } from "./registry";
export { Terminal, type TerminalProps } from "./Terminal";
export { ToolCard, type ToolCardProps } from "./ToolCard";
export { ToolGroup, type ToolGroupProps, type ToolRef } from "./ToolGroup";
