export {
  DaemonRpcError,
  DaemonUnavailableError,
  connectDaemon,
  type DaemonClient,
} from './client.js';
export {
  DEFAULT_MAX_LINE_BYTES,
  FrameTooLargeError,
  createFrameDecoder,
  encodeFrame,
} from './framing.js';
export {
  UnsafePrivateDirError,
  ensurePrivateDir,
  resolveRuntimePaths,
  type RuntimePaths,
} from './paths.js';
export type {
  TildeRpcMethod,
  TildeRpcMethods,
} from './rpc-methods.js';
export type {
  ActivityItem,
  ConnectionEvent,
  ConversationMessage,
  ConversationStatus,
  ConversationSummary,
  CustomProviderConfig,
  DaemonEvent,
  DesktopSessionInfo,
  DistroInfo,
  ElevationHandoff,
  ElevationMode,
  JsonRpcError,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  LocalModelCandidate,
  MachineProfile,
  OAuthStartResult,
  PiAuthStatus,
  PlanCheckPayload,
  PlanDecision,
  PlanStatus,
  PlanStep,
  ProviderAuthStatus,
  ProviderCheck,
  TaskSummary,
  TildeConfig,
  TildeEvent,
} from './types.js';
