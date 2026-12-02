// Pi configuration files: format-preserving edits, proposals and consented writes.
// docs/design/services.md §2 ("diff → consent → log") and §3.3.
//
// Typical use (MCP or models service):
//   const file = await readConfigFile(paths.mcpJson);
//   const parsed = parseConfigText(file.text, CONFIG_FILE_FORMAT["mcp.json"]);           // refuse when !ok
//   const after = applyJsonEdits(file.text, [{ path: ["mcpServers", name], value }], "json");
//   const proposal = buildProposal({ target, kind: "add-mcp-server", before: file.text, after, summary, followUp });
//   const result = await consent.review(proposal);         // ./consent.ts: diff + modal Save/Cancel + log
//
// Pure text helpers live in ./jsoncEdit.ts, file I/O in ./apply.ts, the VS Code dialog in ./consent.ts.
// This index re-exports the first two only, so importing it never pulls in `vscode`.

export {
  type ApplyOptions,
  acquirePiFileLock,
  applyProposal,
  backupFolderFor,
  type ConfigFileSnapshot,
  DEFAULT_BACKUP_GENERATIONS,
  LockedError,
  readConfigFile,
  rotateBackups,
  type ValidationOutcome,
} from "./apply";
export {
  applyJsonEdits,
  buildProposal,
  ConfigEditError,
  type ConfigEditErrorCode,
  type ConfigParseError,
  type ConfigParseErrorCode,
  DEFAULT_FORMATTING,
  detectFormatting,
  type JSONPath,
  type JsonEdit,
  type ParseResult,
  type ProposalInput,
  parseConfigText,
  sha256,
  stripJsonCommentsLikePi,
  type TextFormatting,
} from "./jsoncEdit";
