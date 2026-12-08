// The Pi process layer: find `pi`, start it in RPC mode, and talk to it (core.md 3, 10).
// Nothing in this directory imports `vscode`.

export {
  createPiLauncher,
  createPiLauncherWith,
  type HostPiLauncher,
  isNoModelMessage,
  PiLaunchError,
  type PiLaunchFailureReason,
} from "./launcher";
export {
  describeLocateFailure,
  isAtLeast,
  parseVersion,
  RECOMMENDED_PI_VERSION,
  shouldRecommendPiUpdate,
} from "./locator";
export { COMMAND_TIMEOUTS, DEFAULT_COMMAND_TIMEOUT_MS, defaultTimeoutFor, RpcConnection } from "./rpcClient";
export type { PiTransport, ProcessHandle, TransportExit } from "./transport";
