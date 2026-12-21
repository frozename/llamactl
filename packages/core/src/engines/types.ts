import type { SignalIdentity } from "../pidIdentity.js";
import type { ResolvedEnv } from "../types.js";
import type { OmlxManagedModelSettings } from "./omlx-model-settings.js";

export type EngineName = "llamacpp" | "omlx" | "strata" | "kapitsa" | "libosmos" | "splash";

export interface EngineBootEnv {
  LLAMACTL_MODELS_DIR?: string;
  LLAMA_CPP_MODELS?: string;
  LLAMACTL_RUNTIME_DIR?: string;
  workloadName?: string;
  machineProfile?: ResolvedEnv["LLAMA_CPP_MACHINE_PROFILE"];
}

export interface ModelHostHostedModel {
  rel: string;
  lora_path?: string;
  dflash?: {
    enabled: boolean;
    dflash_enabled?: boolean;
    dflash_draft_model?: string | null;
    dflash_draft_quant_enabled?: boolean;
    dflash_draft_quant_weight_bits?: number;
    dflash_draft_quant_activation_bits?: number;
    dflash_draft_quant_group_size?: number;
    dflash_max_ctx?: number | null;
    dflash_in_memory_cache?: boolean;
    dflash_in_memory_cache_max_entries?: number;
    dflash_in_memory_cache_max_bytes?: number;
    dflash_ssd_cache?: boolean;
    dflash_draft_window_size?: number;
    dflash_draft_sink_size?: number;
    dflash_verify_mode?: string | null;
  };
  /**
   * #282 DF-09: per-model oMLX settings managed by llamactl. Reconciled into
   * oMLX's model_settings.json (see engines/omlx-model-settings.ts); dflash_*
   * keys stay owned by the dflash block above.
   */
  omlx?: OmlxManagedModelSettings;
}

/**
 * Optional readiness probe (issue #220): some engines (e.g. Gufo behind a
 * llama-server shim) list their id on /v1/models and answer /health before
 * the weights are loaded. A probe declares the endpoint that actually means
 * "can serve": GET <path> must return expectStatus, and when expectJson is
 * set, the JSON body must contain those top-level key/values.
 */
export interface ModelHostReadiness {
  path: string;
  expectStatus?: number;
  expectJson?: Record<string, string | number | boolean>;
}

export interface SplashLaunchPaths {
  modelDir: string;
  draftModelDir: string;
}

export interface ModelHostSpecForEngine {
  engine: EngineName;
  binary: string;
  endpoint: { host: string; port: number };
  hostedModels: ModelHostHostedModel[];
  resources?: { expectedMemoryGiB?: number };
  extraArgs: string[];
  timeoutSeconds: number;
  readiness?: ModelHostReadiness;
  omlxCacheEpoch?: number;
  splash?: SplashLaunchPaths;
}

export interface EngineAdapter {
  name: EngineName;
  validateSpec(spec: ModelHostSpecForEngine): { ok: true } | { ok: false; error: string };
  /**
   * #557: a read-only check of the launch inputs that only the boot env can
   * resolve; it must create or write nothing. `startModelHost` runs it after
   * `validateSpec` and after the bind, apiKeyRef and residency-group refusals,
   * but before the manifest save and before any reap or adopt of a prior host,
   * so a refusal leaves the running host and its saved desired state untouched.
   * It is skipped when `opts.restart` is not true and the recorded state or the
   * starting record carries the current spec hash: an unchanged-spec adopt
   * never reaches `prepareLaunch` and must not be gated on launch inputs.
   * `prepareLaunch` keeps its own checks.
   */
  preflightLaunch?(
    spec: ModelHostSpecForEngine,
    env: EngineBootEnv,
  ): { ok: true } | { ok: false; error: string };
  prepareLaunch?(spec: ModelHostSpecForEngine, env: EngineBootEnv): Promise<void>;
  buildBootCommand(
    spec: ModelHostSpecForEngine,
    env: EngineBootEnv,
  ): { binary: string; args: string[]; envOverrides?: Record<string, string> };
  /**
   * Resolves when the engine is serving at least one model (not just process-alive).
   * `modelIds` lists what the engine advertises via /v1/models. When `readiness`
   * is given, the probe endpoint must also pass before ready flips true.
   */
  probeReady(
    endpoint: { host: string; port: number },
    timeoutMs: number,
    readiness?: ModelHostReadiness,
  ): Promise<{ ready: boolean; modelIds: string[] }>;
  /**
   * Tear down the engine process. When `identity` carries a `recordPath`,
   * the pid is verified against the tracking record before any signal is
   * sent — a recycled or unverifiable pid is left running.
   */
  teardown(pid: number, identity?: SignalIdentity): Promise<void>;
}

/**
 * Parsed from oMLX GET /api/status (pinned feec0a0e). Not observable for
 * DFlash engines (server.py:3171-3188 walks engine._engine only).
 */
export type NativeModelActivity = { activeRequests: number; waitingRequests: number };

/** Parsed oMLX GET /v1/models/status entry for one hosted model (pinned jundot/omlx feec0a0e). Pure; no IO. */
export type NativeModelStatusObservation =
  | { state: "discovered" | "loading"; modelId: string; engineType?: string }
  | {
      state: "loaded";
      modelId: string;
      actualSize: number | null;
      residentEstimatedSize: number | null;
      engineType?: string;
    }
  | { state: "failed"; reason: "ModelNotListed" | "MalformedStatus" | "IdentityUnverified" };

/**
 * "discovered" means listed by oMLX but not loaded, and is NOT serving-ready.
 * "resident" means loaded, but the configured readiness probe has not passed.
 * "ready" means loaded, and readiness passed or none is configured.
 * HTTP and auth outcomes (unreachable, unauthorized, unsupported) and "busy"
 * are added by the remote client slice.
 */
export type NativeModelResidency =
  | { state: "discovered" | "loading"; modelId: string }
  | {
      state: "resident" | "ready";
      modelId: string;
      actualSize: number | null;
      residentEstimatedSize: number | null;
    }
  | { state: "failed"; reason: "ModelNotListed" | "MalformedStatus" | "IdentityUnverified" };
