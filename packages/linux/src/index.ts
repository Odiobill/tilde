export {
  collectMachineProfile,
  detectDesktopSession,
  formatProfileForPrompt,
  parseOsRelease,
} from './profiler.js';
export {
  DEFAULT_MAX_MEMORY_BYTES,
  MemoryDiskChangedError,
  MemoryTooLargeError,
  appendNoteContent,
  createMemoryStore,
  hashMemoryContent,
  type MemoryDiskSnapshot,
  type MemoryStore,
  type WriteAtomicCheckedOptions,
} from './memory.js';
export {
  checkCommandGuardrails,
  type GuardrailVerdict,
} from './guardrails.js';
export {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_SHELL_TIMEOUT_MS,
  runUserShell,
  type ShellOutputChunk,
  type ShellRunOptions,
  type ShellRunResult,
} from './shell.js';
export {
  editFilePatch,
  listDirectory,
  readFileSlice,
  writeFileFull,
  type DirectoryEntry,
  type ListDirectoryOptions,
  type ReadFileSliceOptions,
  type ReadFileSliceResult,
} from './files.js';
export {
  DEFAULT_MAX_OUTPUT_TAIL_BYTES,
  PlanAlreadySettledError,
  PlanNotFoundError,
  PlanStore,
  isPidAlive,
  readExitReceipt,
  renderPlanShellScript,
  type CreatePlanInput,
  type PlanStoreOptions,
} from './plans.js';
export {
  checkMaintenanceReadiness,
  collectPlanEvidence,
  readHostBootId,
  readPidStarttime,
  reconcileExecution,
  type ExecutionEvidence,
  type ExecutionReconciliation,
  type MaintenanceBlocker,
  type MaintenanceBlockerReason,
  type MaintenanceReadiness,
} from './execution-evidence.js';
export {
  SNAPSHOT_FORMAT_VERSION,
  SnapshotBusyError,
  SnapshotIntegrityError,
  SnapshotTargetError,
  captureSnapshot,
  readMachineId,
  type CaptureSnapshotOptions,
  type SnapshotFileEntry,
  type SnapshotManifest,
  type SnapshotMode,
  type SnapshotWebPolicySummary,
} from './snapshot.js';
export {
  RESTORE_JOURNAL_FILENAME,
  SUPPORTED_WORKSPACE_SCHEMA,
  WEB_RESTORE_PENDING_FILENAME,
  RestoreInterruptedError,
  SnapshotValidationError,
  WebRestoreClaimRequiredError,
  assertRestoreNotPending,
  checkSnapshot,
  clearWebRestorePending,
  readWebRestorePending,
  recoverInterruptedRestore,
  restoreJournalPath,
  restoreSnapshot,
  webRestorePendingPath,
  type CheckSnapshotOptions,
  type RecoverInterruptedRestoreResult,
  type RestoreJournal,
  type RestoreJournalPhase,
  type RestoreSnapshotOptions,
  type WebRestorePendingRecord,
} from './restore.js';
export {
  ElevationBroker,
  type ElevationBrokerOptions,
  type ExecutePlanOptions,
  type WatchRunningPlanOptions,
} from './elevation.js';
export {
  LINUX_CODEMODE_NAMESPACE,
  createLinuxCodemodeTools,
  type LinuxCodemodeDeps,
} from './codemode-namespaces.js';
export {
  DiskReportError,
  collectDisk,
  listKnownMounts,
  parseMountInfo,
  type CollectDiskOptions,
  type DiskReportErrorCode,
  type LstatBigIntLike,
  type MountInfoEntry,
  type StatFsBigIntLike,
} from './disk-report.js';
