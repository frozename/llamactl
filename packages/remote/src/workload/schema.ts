import { z } from "zod";

import { ModelHostReadinessSchema } from "./modelhost-schema.js";

/**
 * ModelRun — declarative request for "this model should run on this
 * node with these args". Analogous to a Kubernetes Pod spec scoped to
 * llama.cpp: the user writes one, `llamactl apply -f` reconciles
 * against the live node, and the optional controller daemon keeps
 * re-reconciling on a timer.
 *
 * Phase D used a single-node shape (`spec.node: string`). The
 * multi-workload runtime keeps that field while letting several
 * ModelRuns coexist on one node as separate processes, each tracked
 * by workload name. Phase E still widens this to `spec.nodes: string[]`
 * for tensor-parallel RPC coordinators without breaking v1 manifests
 * (the reconciler accepts either shape).
 */

export const ModelRunTargetSchema = z.object({
  /**
   * `rel` — a repo/file.gguf path resolved against the target node's
   * LLAMA_CPP_MODELS directory. `alias` — a preset name that the node
   * resolves via its own resolveTarget (e.g. "best", "fast").
   */
  kind: z.enum(["rel", "alias"]).default("rel"),
  value: z.string().min(1),
});

export const ModelRunEndpointSchema = z.object({
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
});

export const ModelRunWorkerSchema = z.object({
  node: z.string().min(1),
  /** IP or hostname the coordinator can reach this worker on. */
  rpcHost: z.string().min(1),
  /** TCP port rpc-server binds to on this worker. */
  rpcPort: z.number().int().min(1).max(65535),
  extraArgs: z.array(z.string()).default([]),
  timeoutSeconds: z.number().int().positive().max(600).default(30),
});

export const ModelRunSpecSchema = z.object({
  node: z.union([z.literal("auto"), z.string().min(1)]).default("auto"),
  enabled: z.boolean().default(true),
  target: ModelRunTargetSchema,
  extraArgs: z.array(z.string()).default([]),
  /**
   * Optional worker pool for llama.cpp RPC (Phase E). When non-empty,
   * `spec.node` is treated as the coordinator: each worker is started
   * with rpc-server on its (rpcHost, rpcPort), then the coordinator's
   * llama-server launches with `--rpc host1:port1,host2:port2,...`
   * appended to extraArgs. Delete tears down in reverse order.
   */
  workers: z.array(ModelRunWorkerSchema).default([]),
  /**
   * Restart semantics for the optional controller daemon. `Always`
   * restarts the server whenever /health drops. `OnFailure` restarts
   * only when the exit code was non-zero. `Never` leaves a crashed
   * server alone. The imperative `apply` command always starts the
   * server once regardless of this value.
   */
  restartPolicy: z.enum(["Always", "OnFailure", "Never"]).default("Always"),
  resources: z
    .object({
      expectedMemoryGiB: z.number().positive().optional(),
    })
    .optional(),
  /** Optional llama-server bind endpoint override for this workload. Launch,
   *  readiness, status probes and managed replacement compare against this
   *  endpoint instead of the node's LLAMA_CPP_HOST/LLAMA_CPP_PORT default. */
  endpoint: ModelRunEndpointSchema.optional(),
  /** Optional absolute path to the llama-server binary for this workload. */
  binary: z.string().optional(),
  timeoutSeconds: z.number().int().positive().max(600).default(60),
  /**
   * Marks this workload as a gateway registration rather than an
   * agent llama-server launch. When true, `spec.node` must name a
   * gateway-kind node (sirius/embersynth/…); the reconciler takes
   * the gateway path — register `target` in the gateway's model
   * catalog instead of starting a local process. Full cross-repo
   * registry wiring is the follow-up; for now the gateway branch
   * lands a `Pending` status with a clear condition so the seam is
   * visible and manifests validate cleanly.
   */
  gateway: z.boolean().default(false),
  /**
   * Opt-in for binds outside the loopback set. Without this, the core
   * launch boundary refuses `--host` values that would expose the
   * server beyond localhost.
   */
  allowExternalBind: z.boolean().default(false),
  /**
   * When true, internal callers should address this workload through
   * the local internal proxy endpoint instead of the workload's direct
   * llama-server URL.
   */
  useProxy: z.boolean().optional(),
  /**
   * Placement strategy for scheduler-autos. `auto` enables
   * cross-node scheduling when `node` is unset/auto.
   * `pinned` keeps the workload on its current node.
   */
  placement: z.enum(["auto", "pinned"]).optional(),
  /**
   * Opt-in completion-based liveness probe for the supervisor. When enabled,
   * the supervisor periodically issues a tiny chat completion and recycles the
   * workload after repeated 5xx/timeout despite `/health` still returning 200
   * (the long-lived-server wedge the health probe alone cannot see). Default off.
   *
   * `timeoutSeconds` is capped at 30 so a stalled probe can't block the
   * supervisor's tick (every workload is probed in one pass) beyond the default
   * tick interval. The probe competes for the inference slot, so on a SINGLE-slot
   * server under sustained long synchronous calls the probe can queue behind a
   * legitimate request and time out — prefer multi-slot / mostly-idle workloads,
   * or a generous `everyNTicks`. (Busy-aware probing is a follow-up.)
   */
  completionProbe: z
    .object({
      enabled: z.boolean().default(false),
      path: z.string().default("/v1/chat/completions"),
      prompt: z.string().default("ping"),
      model: z.string().optional(),
      maxTokens: z.number().int().positive().max(64).default(1),
      timeoutSeconds: z.number().int().positive().max(30).default(20),
      everyNTicks: z.number().int().positive().max(240).default(4),
    })
    .optional(),
  /**
   * #220: optional declared serving probe, the same normalized shape as
   * ModelHost spec.readiness. When set, this ModelRun's routes are hidden
   * from /v1/models and pinned chat gets the typed model_not_loaded 503
   * until the probe passes; startServer still waits on /health. Absent
   * keeps today's behaviour.
   */
  readiness: ModelHostReadinessSchema.optional(),
});

export const ModelRunConditionSchema = z.object({
  type: z.string(),
  status: z.enum(["True", "False", "Unknown"]),
  reason: z.string().optional(),
  message: z.string().optional(),
  lastTransitionTime: z.string(),
});

export const ModelRunStatusSchema = z.object({
  phase: z.enum(["Pending", "Running", "Failed", "Stopped"]),
  serverPid: z.number().nullable().default(null),
  endpoint: z.string().nullable().default(null),
  lastTransitionTime: z.string(),
  conditions: z.array(ModelRunConditionSchema).default([]),
});

export const ModelRunMetadataSchema = z.object({
  name: z
    .string()
    .regex(
      /^[a-z0-9][-a-z0-9]{0,62}$/,
      "name must be lowercase alphanumeric with dashes, max 63 chars",
    ),
  labels: z.record(z.string(), z.string()).default({}),
  annotations: z.record(z.string(), z.string()).default({}),
});

export const ModelRunSchema = z.object({
  apiVersion: z.literal("llamactl/v1"),
  kind: z.literal("ModelRun"),
  metadata: ModelRunMetadataSchema,
  spec: ModelRunSpecSchema,
  status: ModelRunStatusSchema.optional(),
});

export type ModelRunTarget = z.infer<typeof ModelRunTargetSchema>;
export type ModelRunEndpoint = z.infer<typeof ModelRunEndpointSchema>;
export type ModelRunWorker = z.infer<typeof ModelRunWorkerSchema>;
export type ModelRunSpec = z.infer<typeof ModelRunSpecSchema>;
export type ModelRunCondition = z.infer<typeof ModelRunConditionSchema>;
export type ModelRunStatus = z.infer<typeof ModelRunStatusSchema>;
export type ModelRunMetadata = z.infer<typeof ModelRunMetadataSchema>;
export type ModelRun = z.infer<typeof ModelRunSchema>;
