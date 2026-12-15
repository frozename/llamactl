export {
  type BackendProbe,
  type IsolationBackend,
  selectBackend,
  type WorkspaceTreeUsage,
} from "./backend.js";
export {
  ENV,
  type EnvEntry,
  type EnvName,
  type EnvSource,
  InvalidRootError,
  readEnv,
  resolveRoot,
} from "./env.js";
export { scheduleDeadline, systemClock } from "./exec/clock.js";
export { needsWholeUnit, runStructuredExec } from "./exec/core.js";
export { runExec } from "./exec/run.js";
export type {
  ExecClock,
  ExecOptions,
  ExecResult,
  IsolationChild,
  IsolationExit,
  IsolationLeaseOptions,
  IsolationSpawnOptions,
  IsolationUnit,
  StructuredExecResult,
  WorkspaceStorageBudget,
} from "./exec/types.js";
export {
  LeaseRuntime,
  type LeaseRuntimeOptions,
  type LeaseRuntimeResult,
} from "./lease/runtime.js";
export {
  type CacheKeyInputs,
  computePatchSetDigest,
  deriveCacheKey,
  derivePrepareNamespace,
  type RegistryConfig,
  registryIdentity,
} from "./prepare/cache-key.js";
export {
  DEFAULT_DEPENDENCY_INPUT_LIMITS,
  type DependencyInputLimits,
  type LockfileCandidates,
  parseBunLock,
  selectLockfile,
  validateDependencyInputs,
  validateLockfilePolicy,
} from "./prepare/lockfile.js";
export { type Release, TupleLocks } from "./prepare/locks.js";
export {
  expandMembers,
  type ListDirectories,
  type MemberDirectory,
  parseMemberPatterns,
} from "./prepare/members.js";
export { runPrepare, type RunPrepareContext } from "./prepare/run.js";
export {
  type CacheTuple,
  type DependencyCachePublication,
  type DependencyCacheStore,
  type DependencyInputs,
  type DependencyPreparePin,
  type DependencyPreparer,
  type DependencyViews,
  type EntryCheck,
  type FillOutcome,
  PrepareInputError,
  type PrepareNetwork,
  type ValidatedInputs,
} from "./prepare/types.js";
export * from "./workspace/index.js";
