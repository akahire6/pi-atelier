// Public surface of the platform for the other webview lanes. Import from "../platform" (this file);
// deep imports of platform internals are not part of the contract.
//
// There is deliberately no localization helper here: call `l10n.t("…")` from
// `import * as l10n from "@vscode/l10n"` directly (design §13).

export type { Politeness } from "./announcer";
export { hostToastText, requestErrorText } from "./codes";
export {
  characterCount,
  entryCount,
  fileCount,
  hunkCount,
  itemCount,
  keyCount,
  lineCount,
  matchCount,
  resultCount,
} from "./counts";
export {
  type Formatters,
  formatBytes,
  formatDuration,
  formatInteger,
  formatPercent,
  formatTime,
  formatTokens,
  formattersFor,
} from "./format";
export type { HostConnection } from "./host";
export { type BoundCommand, boundChord } from "./keybindings";
export {
  type Chord,
  type CompositionGuard,
  chordLabels,
  chordOf,
  createCompositionGuard,
  isComposing,
  isTextEntryTarget,
  type KeyLike,
  matchesChord,
} from "./keys";
export type { LocalActions } from "./local";
export type { DraftState, ScrollAnchor } from "./persist";
export type { Platform, PlatformRequestOptions } from "./platform";
export {
  PlatformProvider,
  useAnnounce,
  useBody,
  useChat,
  useConfig,
  useExpanded,
  useFormat,
  useGlobalKeydown,
  useHostInfo,
  useImage,
  useLocalActions,
  useLocalUi,
  useNow,
  usePlatform,
  useRequest,
  useRow,
  useSend,
  useShallow,
  useSnapshot,
  useToast,
  useUiAction,
} from "./react";
export { isRequestError, RequestError, type RequestErrorCode } from "./requests";
export type { ImageValue, ResourceState } from "./resources";
export type { ChatState, ConnectionStatus, HostInfo, LocalUiState } from "./store";
export { isDarkTheme, isHighContrast } from "./theme";
export type { ToastAction, ToastInput, ToastItem, ToastLevel } from "./toasts";
export type { UiActionKind, UiActionOf } from "./uiActions";
