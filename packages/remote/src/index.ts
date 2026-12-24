// ---- CLI subscription backends (Phase 1 of trifold-orchestrating-engelbart) ----
export {
  appendCliJournal,
  CLI_PRESETS,
  type CliJournalEntry,
  cliJournalPathFor,
  type CliProviderOptions,
  createCliSubprocessProvider,
  defaultCliJournalDir,
  expandArgs,
  messagesToPrompt,
  type ResolvedCliInvocation,
  resolvePreset,
  type SpawnFn,
  type SpawnResult,
  type SpawnStreamFn,
  type SpawnStreamResult,
} from "./cli/index.js";
export * from "./client/infra-client.js";
export {
  assertFingerprintMatch,
  buildPinnedLinks,
  makePinnedFetch,
  type PinnedFetch,
  type PinnedFetchFactory,
} from "./client/links.js";
export {
  createNodeClient,
  createRemoteNodeClient,
  type NodeClient,
  type TunnelSendFn,
  type TunnelSubscribeFn,
} from "./client/node-client.js";
export * as bootstrapTokens from "./config/bootstrap-tokens.js";
export * as embersynth from "./config/embersynth.js";
export * as providerNodes from "./config/provider-nodes.js";
export {
  findCliBindingForNode,
  parseProviderNodeName,
  synthesizeProviderNodes,
} from "./config/provider-nodes.js";
export * as siriusProviders from "./config/sirius-providers.js";
export {
  buildConsoleRouter,
  CONSOLE_ALLOWLIST,
  type ConsoleAllowlistEntry,
  type ConsoleLookupWorkload,
  type ConsoleProcedureType,
  serverStopPrecheck,
} from "./console/allowlist.js";
export {
  checkConsoleHost,
  checkConsoleSameOrigin,
  checkConsoleSession,
  checkConsoleTrpcPath,
  CONSOLE_MAX_BATCH_SEGMENTS,
  type ConsoleSession,
  type ConsoleTrpcPathCheck,
  newConsoleSession,
} from "./console/guards.js";
export {
  CONSOLE_NODE_SEGMENT,
  type ConsoleNodeCheck,
  parseConsoleNodePath,
  validateConsoleNode,
} from "./console/node-route.js";
export { type PenumbraHandoffs } from "./console/penumbra.js";
export { redactDeep } from "./console/redact.js";
export {
  type RunningConsoleServer,
  startConsoleServer,
  type StartConsoleServerOptions,
} from "./console/server.js";
export {
  __resetDispatchClientCacheForTests,
  buildDispatchRouter,
  type BuildDispatchRouterOptions,
  CONTROL_PLANE_ONLY,
  type DispatchResolutionCode,
  DispatchResolutionError,
  type DispatchRouter,
  type DispatchTarget,
  getDispatchClient,
  type OnUnresolvable,
  resolveDispatchTarget,
} from "./dispatch/router.js";
export { createLegacyLocalExecutor } from "./inference/legacy-local-executor.js";
export * as infraArtifactsFetch from "./infra/artifacts-fetch.js";
export * as infraInstall from "./infra/install.js";
export * as infraLayout from "./infra/layout.js";
export * as infraServices from "./infra/services.js";
export * as infraSpec from "./infra/spec.js";
export { appendOpsChatAudit, type OpsChatAuditEntry, readOpsChatAudit } from "./ops-chat/audit.js";
export {
  dispatchOpsChatTool,
  KNOWN_OPS_CHAT_TOOLS,
  OPS_CHAT_TOOLS,
  opsChatStopRefusal,
  type ToolTier as OpsChatTier,
  type OpsChatToolName,
  toolTier as opsChatToolTier,
  type Surface,
  toolSurfaces,
} from "./ops-chat/dispatch.js";
export {
  type LoopExecutorOptions,
  sessionCount as opsChatSessionCount,
  resetSessions as resetOpsChatSessions,
  runLoopExecutor,
  submitOutcome as submitOpsChatStepOutcome,
} from "./ops-chat/loop-executor.js";
export {
  type OpsChatDone,
  OpsChatDoneSchema,
  type OpsChatPlanProposed,
  OpsChatPlanProposedSchema,
  type OpsChatRefusal,
  OpsChatRefusalSchema,
  type OpsChatStepOutcome,
  OpsChatStepOutcomeSchema,
  type OpsChatStreamEvent,
  OpsChatStreamEventSchema,
} from "./ops-chat/loop-schema.js";
export {
  checkRefusal,
  DEFAULT_REFUSAL_RULES,
  normalizeGoal,
  type RefusalMatch,
} from "./ops-chat/refusals.js";
export { providerForCloudNode, providerForNode } from "./providers/factory.js";
export {
  type BackendExecutionContext,
  type BackendExecutor,
  type BackendExecutorDescription,
  createProxy,
  dispatchProxyRequest,
  publishUnifiedPeerSnapshots,
  type UnifiedProxy,
  unifiedProxyEnabled,
  type UnifiedProxyOptions,
} from "./proxy/create-proxy.js";
export {
  createManagedProfileDemandGateway,
  type ManagedProfileDemandBinding,
  type ManagedProfileDemandGatewayOptions,
  type ManagedProfileDemandOwner,
  type ManagedProfileDemandState,
  type ManagedProfileParkingEvent,
} from "./proxy/managed-profile-demand-gateway.js";
export { createPinnedManagedProfileDemandOwner } from "./proxy/managed-profile-demand-owner.js";
export {
  createManagedProfileParkingCapture,
  type ManagedProfileParkingSnapshot,
} from "./proxy/managed-profile-parking-capture.js";
export {
  type BenchReport,
  type PerQueryResult,
  type RagBenchManifest,
  RagBenchManifestSchema,
  type RagBenchQuery,
  RagBenchQuerySchema,
  type RagSearchCaller,
  runRagBench,
} from "./rag/bench.js";
// ---- RAG ingestion pipelines (R1.a + R1.b) ----
export {
  type DraftContext,
  draftPipeline,
  type DraftResult,
  type Journal,
  type JournalEntry,
  nextRunAt,
  openJournal,
  type PipelineSchedulerHandle,
  type PipelineSchedulerOptions,
  type PriorIngestion,
  type RagPipelineManifest,
  RagPipelineManifestSchema,
  type RagPipelineSpec,
  RagPipelineSpecSchema,
  runPipeline,
  type RunPipelineOptions,
  type RunSummary,
  type SchedulerJournalEntry,
  type SourceSpec,
  startPipelineScheduler,
  type TickReport,
  type TransformSpec,
} from "./rag/pipeline/index.js";
export {
  applyPipeline,
  defaultPipelinesDir,
  journalPathFor,
  listPipelines,
  loadPipeline,
  pipelineDir,
  type PipelineRecord,
  removePipeline,
  writeLastRun,
} from "./rag/pipeline/store.js";
export type { CapturedRequest, RequestSummary } from "./request-capture/store.js";
export type { ResidencyApplyProfileResult } from "./residency/apply-profile.js";
export { RESIDENCY_GROUP_LABEL, residencyGroupLabelOf } from "./residency/coordinator.js";
export {
  type DirectLifecycleOpts,
  exclusiveGroupLaunchRefusal,
  runDirectResidencyStart,
  runDirectResidencyStop,
} from "./residency/direct-lifecycle.js";
export {
  RESIDENCY_CALIBRATION_KEY_TOOL,
  RESIDENCY_CONTROL_TOOL,
  residencyCalibrationKeyInput,
  residencyControlInput,
  type ResidencyControlResult,
} from "./residency/managed-operator-control.js";
export {
  effectiveResidencyPolicy,
  invalidNodeRunWarnings,
  nodeRunKnobScopeWarnings,
  RESIDENCY_POLICY_KNOBS,
  type ResidencyPolicyKnob,
  type ResidencyStatusEffectivePolicy,
} from "./residency/procedures.js";
export {
  MANAGED_PROFILE_PROTOCOL_VERSION,
  RESIDENCY_APPLY_PROFILE_TOOL,
  residencyApplyProfileToolInput,
} from "./residency/profile-protocol.js";
export {
  type AdmissionRejectCode,
  type AdmissionRequest,
  createRequestAdmission,
  type Release,
  type RequestAdmission,
  RequestAdmissionError,
  type RequestAdmissionOptions,
} from "./residency/request-admission.js";
export { defaultResidencyStorePath } from "./residency/store.js";
export {
  type NodeManagedAdmissionOptions,
  openNodeManagedAdmission,
  type VerifiedNodeCapacity,
} from "./residency/target-admission-policy.js";
export {
  type AppRouter,
  BUILT_IN_PLANNER_TOOLS,
  directWorkloadProvenDown,
  mergePlannerTools,
  router,
} from "./router.js";
export type {
  RemoveServiceOptions,
  RuntimeBackend,
  ServiceDeployment,
  ServiceFilter,
  ServiceInstance,
  ServiceRef,
} from "./runtime/backend.js";
export {
  createDockerBackend,
  DockerBackend,
  type DockerBackendOptions,
} from "./runtime/docker/backend.js";
export { RuntimeError, type RuntimeErrorCode } from "./runtime/errors.js";
export {
  createKubernetesBackend,
  KubernetesBackend,
  type KubernetesBackendOptions,
} from "./runtime/kubernetes/backend.js";
export {
  createKubernetesClient,
  type KubernetesClient,
  type KubernetesClientOptions,
} from "./runtime/kubernetes/client.js";
export type { AgentBuildManifest } from "./server/artifacts.js";
export * as auth from "./server/auth.js";
export {
  admissionErrorResponse,
  admitChatCompletions,
  CHAT_INGRESS_MODEL,
  createChatCompletionsAdmission,
} from "./server/chat-admission.js";
export {
  residencyLeasesEnabled,
  type RunningAgent,
  type StartAgentOptions,
  startAgentServer,
} from "./server/serve.js";
export { startManagedAgentServer } from "./server/start-managed-agent.js";
export * as tls from "./server/tls.js";
export * as tunnel from "./tunnel/index.js";
export * as workloadApply from "./workload/apply.js";
export * as workloadGatewayHandlers from "./workload/gateway-handlers/index.js";
export * as workloadLock from "./workload/lock.js";
export * as modelHostStore from "./workload/modelhost-store.js";
export * as noderunApply from "./workload/noderun-apply.js";
export * as noderunReconciler from "./workload/noderun-reconciler.js";
export * as noderunSchema from "./workload/noderun-schema.js";
export * as noderunStore from "./workload/noderun-store.js";
export * as workloadReconciler from "./workload/reconciler.js";
export * as workloadSchema from "./workload/schema.js";
export * as workloadStatusEndpoint from "./workload/status-endpoint.js";

export * as workloadStore from "./workload/store.js";
export * as agentConfig from "@llamactl/core/config/agent-config";
export * as config from "@llamactl/core/config/kubeconfig";

export { listPeers, type PeerNode } from "@llamactl/core/config/peers";
export * as configSchema from "@llamactl/core/config/schema";
export type { ClusterNode, Config, NodeKind } from "@llamactl/core/config/schema";

export {
  LOCAL_NODE_ENDPOINT,
  LOCAL_NODE_NAME,
  resolveNodeKind,
} from "@llamactl/core/config/schema";
export {
  type CliBinding,
  CliBindingSchema,
  type CliPreset,
  CliPresetSchema,
} from "@llamactl/core/config/schema";
