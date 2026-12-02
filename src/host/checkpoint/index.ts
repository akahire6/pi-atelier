// Persistent checkpoints (docs/design/core.md §7): `createCheckpointService` is what the VS Code layer composes
// into `SessionDeps.checkpoints`. vscode-free.

export { type FileOps, nodeFileOps } from "./files";
export { CheckpointRecorder } from "./recorder";
export { checkpointAt, planAt, type RestoreOutcome, restoreFiles } from "./restore";
export {
  type CheckpointServiceHandle,
  type CheckpointServiceOptions,
  createCheckpointService,
  cwdHash,
} from "./service";
export { DiskCheckpointStore } from "./store";
