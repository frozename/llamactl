import type {
  ModelHostHostedModel,
  ModelHostReadiness,
  ModelHostSpecForEngine,
} from "@llamactl/core/engines/types";

import { isSplashQwen, SPLASH_MODEL_ID } from "@llamactl/core/engines";
import { omitUndefined } from "@llamactl/core/object";
import { isIP } from "node:net";
import { basename, isAbsolute, normalize } from "node:path";
import { z } from "zod";

export const LOCAL_NODE_ID = "local" as const;

const ArtifactPrefetchSchema = z
  .strictObject({
    port: z.int().min(1).max(65535),
    tokenRef: z.string().regex(/^(?:file:|env:|keychain:|\$).+$/),
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    timeoutMs: z.int().positive().max(30_000),
    maxBytes: z
      .int()
      .min(4096)
      .max(512 * 1024 * 1024),
    blocks: z
      .array(
        z.strictObject({
          path: z
            .string()
            .max(256)
            .regex(/^\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/),
          index: z.int().nonnegative(),
        }),
      )
      .min(1)
      .max(64),
  })
  .refine(
    ({ blocks }) =>
      new Set(blocks.map(({ path, index }) => `${path}:${String(index)}`)).size === blocks.length,
    {
      path: ["blocks"],
      message: "prefetch blocks must be unique",
    },
  );

export type ArtifactPrefetch = z.infer<typeof ArtifactPrefetchSchema>;

const MODEL_SOURCE_FLAGS = new Set([
  "-m",
  "--model",
  "-mu",
  "--model-url",
  "-hf",
  "-hfr",
  "--hf-repo",
  "-hff",
  "--hf-file",
]);

function allowsArtifactPrefetch(spec: {
  engine: string;
  extraArgs: string[];
  env?: Record<string, string> | undefined;
}): boolean {
  return (
    spec.engine === "llamacpp" &&
    !spec.extraArgs.some((arg) => MODEL_SOURCE_FLAGS.has(arg.split("=", 1)[0] ?? "")) &&
    !Object.keys(spec.env ?? {}).some((key) => /^LLAMA_ARG_(?:MODEL|HF_REPO|HF_FILE)/.test(key))
  );
}

// #282 DF-09: the managed oMLX per-model settings. Every key is optional and
// deliberately carries NO .default(): the document codec in
// @llamactl/core/engines/omlx-model-settings writes only the keys the manifest
// actually sets, so a defaulted key would silently rewrite model_settings.json.
// The key set mirrors OMLX_MANAGED_MODEL_SETTINGS_KEYS; .strict() rejects the
// unmanaged/dangerous keys (ttl_seconds, is_pinned, model_alias,
// trust_remote_code, dflash_*, vlm_mtp_*) that must not be set this way.
export const OmlxModelSettingsSchema = z
  .object({
    max_context_window: z.number().int().positive().optional(),
    max_tokens: z.number().int().positive().optional(),
    chat_template_kwargs: z.record(z.string(), z.json()).optional(),
    forced_ct_kwargs: z.array(z.string().min(1)).optional(),
    enable_thinking: z.boolean().optional(),
    preserve_thinking: z.boolean().optional(),
    thinking_budget_enabled: z.boolean().optional(),
    thinking_budget_tokens: z.number().int().positive().optional(),
    reasoning_parser: z.string().min(1).optional(),
    turboquant_kv_enabled: z.boolean().optional(),
    turboquant_kv_bits: z
      .union([
        z.literal(2),
        z.literal(2.5),
        z.literal(3),
        z.literal(3.5),
        z.literal(4),
        z.literal(6),
        z.literal(8),
      ])
      .optional(),
    turboquant_skip_last: z.boolean().optional(),
    specprefill_enabled: z.boolean().optional(),
    specprefill_draft_model: z.string().min(1).optional(),
    specprefill_keep_pct: z.number().min(0.1).max(0.5).optional(),
    specprefill_threshold: z.number().int().positive().optional(),
    mtp_enabled: z.boolean().optional(),
    mtp_num_draft_tokens: z.number().int().positive().optional(),
  })
  .strict();

/**
 * Label marking a ModelHost as supervised by another controller (e.g. a
 * central one after a node's local controller is retired). Local
 * reconcilers skip labeled hosts; see externalManagerOf.
 */
export const MANAGED_BY_LABEL = "llamactl.io/managed-by";

export function externalManagerOf(manifest: ModelHostManifest): string | null {
  const manager = manifest.metadata.labels?.[MANAGED_BY_LABEL]?.trim();
  return manager === undefined || manager === "" ? null : manager;
}

export const ModelHostHostedModelSchema = z
  .object({
    rel: z.string().min(1),
    // Optional LoRA adapter to serve alongside the base model. Resolved against
    // the same models dir as `rel` (training in packages/train emits adapters
    // there), so the engine can `--lora` an adapter without a second resolver.
    lora_path: z.string().min(1).optional(),
    dflash: z
      .object({
        enabled: z.boolean(),
        dflash_enabled: z.boolean().optional(),
        dflash_draft_model: z.string().min(1).nullable().optional(),
        dflash_draft_quant_enabled: z.boolean().optional(),
        dflash_draft_quant_weight_bits: z.number().int().optional(),
        dflash_draft_quant_activation_bits: z.number().int().optional(),
        dflash_draft_quant_group_size: z.number().int().optional(),
        dflash_max_ctx: z.number().int().optional(),
        dflash_in_memory_cache: z.boolean().optional(),
        dflash_in_memory_cache_max_entries: z.number().int().optional(),
        dflash_in_memory_cache_max_bytes: z.number().int().optional(),
        dflash_ssd_cache: z.boolean().optional(),
        dflash_draft_window_size: z.number().int().optional(),
        dflash_draft_sink_size: z.number().int().optional(),
        dflash_verify_mode: z.string().min(1).nullable().optional(),
      })
      .strict()
      .optional(),
    // #282 DF-09: per-model oMLX settings, omlx-engine-only (the engine gate
    // and the mtp/dflash mutual-exclusion run in ModelHostSpecSchema.superRefine).
    omlx: OmlxModelSettingsSchema.optional(),
  })
  .strict();

export const ModelHostEndpointSchema = z
  .object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
  })
  .strict();

export const ModelHostReadinessSchema = z
  .object({
    path: z.string().startsWith("/"),
    expectStatus: z.number().int().default(200),
    expectJson: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  })
  .strict();

// #214: llama-server endpoints that answer without LLAMA_API_KEY auth —
// the only readiness paths allowed alongside spec.apiKeyRef.
const UNAUTHENTICATED_LLAMA_SERVER_PATHS: ReadonlySet<string> = new Set([
  "/health",
  "/v1/health",
  "/models",
  "/v1/models",
  "/api/tags",
]);

function isApiKeyFlag(token: string): boolean {
  return (
    token === "--api-key" ||
    token === "--api-key-file" ||
    token.startsWith("--api-key=") ||
    token.startsWith("--api-key-file=")
  );
}

// #214: the conflicts a set spec.apiKeyRef refuses — an unsupported engine, a
// second LLAMA_API_KEY source, and a readiness probe llama-server would 401.
function apiKeyRefIssues(spec: {
  apiKeyRef?: string | undefined;
  engine: string;
  env?: Record<string, string> | undefined;
  extraArgs: readonly string[];
  readiness?: { path: string } | undefined;
}): { path: string[]; message: string }[] {
  const issues: { path: string[]; message: string }[] = [];
  if (spec.apiKeyRef === undefined) return issues;
  if (spec.engine !== "llamacpp" && spec.engine !== "splash") {
    issues.push({
      path: ["apiKeyRef"],
      message: "apiKeyRef is only supported for engine llamacpp or Qwen4 Splash",
    });
  }
  if (spec.env?.["LLAMA_API_KEY"] !== undefined) {
    issues.push({
      path: ["env", "LLAMA_API_KEY"],
      message: "LLAMA_API_KEY is owned by spec.apiKeyRef",
    });
  }
  if (spec.extraArgs.some(isApiKeyFlag)) {
    issues.push({
      path: ["extraArgs"],
      message: "--api-key flags in extraArgs conflict with spec.apiKeyRef",
    });
  }
  if (
    spec.readiness !== undefined &&
    !UNAUTHENTICATED_LLAMA_SERVER_PATHS.has(spec.readiness.path.split("?")[0] ?? "")
  ) {
    issues.push({
      path: ["readiness", "path"],
      message:
        "readiness.path must be an unauthenticated llama-server endpoint (/health, /v1/health, /models, /v1/models, /api/tags) when spec.apiKeyRef is set",
    });
  }
  return issues;
}

// #282 DF-09: the omlx conflicts on a parsed spec — settings declared on a
// non-omlx engine, and omlx.mtp_enabled fighting an effective dflash block
// (enabled true with dflash_enabled not explicitly false) for the single
// speculative-decoding path oMLX allows per model.
function hostedModelOmlxIssues(
  engine: string,
  hostedModels: readonly z.infer<typeof ModelHostHostedModelSchema>[],
): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  for (const [index, hostedModel] of hostedModels.entries()) {
    if (hostedModel.omlx !== undefined && engine !== "omlx") {
      issues.push({
        path: ["hostedModels", index, "omlx"],
        message: "hostedModels[].omlx is only supported for engine omlx",
      });
    }
    if (
      hostedModel.omlx?.mtp_enabled === true &&
      hostedModel.dflash?.enabled === true &&
      hostedModel.dflash.dflash_enabled !== false
    ) {
      issues.push({
        path: ["hostedModels", index, "omlx", "mtp_enabled"],
        message:
          "omlx.mtp_enabled and dflash cannot both be enabled; oMLX allows one speculative-decoding path per model",
      });
    }
  }
  return issues;
}

const OMLX_CACHE_OWNER_FLAGS = [
  "--base-path",
  "--model-dir",
  "--paged-ssd-cache-dir",
  "--hf-cache",
  "--no-hf-cache",
  "--slot-save-path",
];

function omlxCacheFlag(arg: string): string {
  return arg.split("=", 1)[0] ?? "";
}

function invalidOmlxCacheSlots(args: readonly string[]): boolean {
  const slots = args
    .map(omlxCacheFlag)
    .flatMap((flag, index) => (flag === "--slot-save-path" ? [index] : []));
  if (slots.length !== 1) return slots.length > 1;
  const index = slots[0] ?? 0;
  const token = args[index] ?? "";
  const value =
    token === "--slot-save-path" ? args[index + 1] : token.slice("--slot-save-path=".length);
  return value !== "auto" && value?.startsWith("/") !== true;
}

function omlxCacheIssue(spec: {
  engine: string;
  omlxCacheEpoch?: number | undefined;
  omlxNativeResidency?: "v0.8.4" | undefined;
  omlxReclaimCheckpointCache?: boolean | undefined;
  omlxReclaimPrefixCacheOnStop?: boolean | undefined;
  extraArgs: readonly string[];
}): { path: string[]; message: string } | undefined {
  if (spec.omlxReclaimCheckpointCache === true && spec.omlxNativeResidency === undefined) {
    return {
      path: ["omlxReclaimCheckpointCache"],
      message: "checkpoint cache reclaim requires native oMLX residency",
    };
  }
  if (spec.omlxReclaimPrefixCacheOnStop === true && spec.omlxNativeResidency === undefined) {
    return {
      path: ["omlxReclaimPrefixCacheOnStop"],
      message: "prefix cache reclaim on stop requires native oMLX residency",
    };
  }
  if (spec.omlxCacheEpoch === undefined) return undefined;
  if (spec.engine !== "omlx") {
    return {
      path: ["omlxCacheEpoch"],
      message: "omlxCacheEpoch is only supported for engine omlx",
    };
  }
  const conflict = spec.extraArgs
    .map(omlxCacheFlag)
    .some(
      (flag) =>
        flag.startsWith("--") &&
        flag !== "--slot-save-path" &&
        OMLX_CACHE_OWNER_FLAGS.some((owned) => owned.startsWith(flag)),
    );
  if (conflict || invalidOmlxCacheSlots(spec.extraArgs)) {
    return {
      path: ["extraArgs"],
      message:
        "oMLX cache owns model, base and cache paths and accepts at most one absolute or auto slot path",
    };
  }
  return undefined;
}

const OMLX_NATIVE_OWNED_ARGS = ["--host", "--port", "--api-key", "--mcp-config"];
const OMLX_NATIVE_OWNED_ENV = [
  "OMLX_HOST",
  "OMLX_PORT",
  "OMLX_MODEL_DIR",
  "OMLX_API_KEY",
  "OMLX_SECRET_KEY",
  "OMLX_MCP_CONFIG",
];

function omlxNativeIssues(spec: {
  omlxNativeResidency?: "v0.8.4" | undefined;
  omlxCacheEpoch?: number | undefined;
  engine: string;
  endpoint: { host: string };
  extraArgs: readonly string[];
  env?: Record<string, string> | undefined;
}): { path: string[]; message: string }[] {
  if (spec.omlxNativeResidency === undefined) return [];
  const { host } = spec.endpoint;
  if (
    spec.engine !== "omlx" ||
    spec.omlxCacheEpoch === undefined ||
    (host !== "::1" && !(isIP(host) === 4 && host.startsWith("127.")))
  ) {
    return [
      {
        path: ["omlxNativeResidency"],
        message: "native oMLX requires the managed cache and a numeric loopback endpoint",
      },
    ];
  }
  if (
    spec.extraArgs
      .map(omlxCacheFlag)
      .some(
        (flag) =>
          flag.startsWith("--") && OMLX_NATIVE_OWNED_ARGS.some((owned) => owned.startsWith(flag)),
      )
  ) {
    return [
      {
        path: ["extraArgs"],
        message: "native oMLX owns its bind, authentication and MCP configuration",
      },
    ];
  }
  const override = OMLX_NATIVE_OWNED_ENV.find((name) => spec.env?.[name] !== undefined);
  return override === undefined
    ? []
    : [
        {
          path: ["env", override],
          message: "native oMLX owns its bind and authentication environment",
        },
      ];
}

// #557: the first --budget token's parsed GiB value, or undefined when absent,
// malformed ("auto", hex, exponent, whitespace, a flag-as-value — none of
// which BUDGET_GIB_RE matches) or
// non-positive — those refusals stay with the libosmos adapter's validateSpec,
// which owns the flag grammar.
const BUDGET_GIB_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

function firstBudgetRaw(extraArgs: readonly string[]): string | undefined {
  for (let i = 0; i < extraArgs.length; i += 1) {
    const token = extraArgs[i];
    if (token === undefined) continue;
    if (token === "--budget") {
      const value = extraArgs[i + 1];
      return value ?? "";
    }
    if (token.startsWith("--budget=")) return token.slice("--budget=".length);
  }
  return undefined;
}

function libosmosBudgetGiB(extraArgs: readonly string[]): number | undefined {
  const raw = firstBudgetRaw(extraArgs);
  if (raw === undefined) return undefined;
  const gib = Number(raw);
  return BUDGET_GIB_RE.test(raw) && Number.isFinite(gib) && gib > 0 ? gib : undefined;
}

// #557: osmos-serve holds the --budget GiB of experts and dense weights in GPU
// memory (osmos 934b51b9 tools/serve/main.c), so residency admission must not
// charge less than that budget. The charge is the larger of residentGiB and
// expectedMemoryGiB when both are declared; auto, malformed and undeclared
// cases are left to the adapter. Disabled manifests carry no admission charge,
// which lets committed-disabled runtime arms be tuned before they are enabled.
function libosmosBudgetIssues(spec: {
  engine: string;
  enabled: boolean;
  resources?:
    | { expectedMemoryGiB?: number | undefined; residentGiB?: number | undefined }
    | undefined;
  extraArgs: readonly string[];
}): { path: PropertyKey[]; message: string }[] {
  if (spec.engine !== "libosmos" || !spec.enabled) return [];
  const { residentGiB, expectedMemoryGiB } = spec.resources ?? {};
  const charge =
    residentGiB !== undefined && expectedMemoryGiB !== undefined
      ? Math.max(residentGiB, expectedMemoryGiB)
      : (residentGiB ?? expectedMemoryGiB);
  if (charge === undefined) return [];
  const raw = firstBudgetRaw(spec.extraArgs);
  const budget = libosmosBudgetGiB(spec.extraArgs);
  if (raw === undefined || budget === undefined || budget <= charge) return [];
  return [
    {
      path: ["extraArgs"],
      message: `libosmos --budget ${raw} GiB exceeds the declared memory charge of ${String(charge)} GiB (the larger of resources.residentGiB and resources.expectedMemoryGiB): osmos-serve holds the --budget weights in GPU memory, so admission must reserve at least that much`,
    },
  ];
}

const SplashArtifactPath = z
  .string()
  .refine(
    (path) =>
      isAbsolute(path) &&
      normalize(path) === path &&
      !path.includes("\0") &&
      !path.includes("\n") &&
      !path.includes("\r"),
    "Splash artifacts require normalized absolute paths",
  );

const SplashLaunchPathsSchema = z
  .object({
    modelDir: SplashArtifactPath,
    draftModelDir: SplashArtifactPath,
  })
  .strict();

export const ModelHostSpecSchema = z
  .object({
    // Engine selection. The registry in packages/core/src/engines/ holds
    // the canonical list; this enum mirrors it. New engines land here when
    // their adapter is wired into ENGINES.
    engine: z.enum(["llamacpp", "omlx", "strata", "kapitsa", "libosmos", "splash"]),
    node: z.string().min(1),
    enabled: z.boolean().default(true),
    binary: z.string().min(1),
    // residentGiB / diskBackedGiB mirror the catalog's memory.{residentGiB,
    // diskBackedGiB} (#529/#541). residentGiB is the admission charge (the
    // larger of it and expectedMemoryGiB when both are declared);
    // expectedMemoryGiB keeps its meaning (oMLX --memory-guard-gb). Both new
    // fields are admission metadata: outside the spec hash and the engine spec.
    resources: z
      .object({
        expectedMemoryGiB: z.number().positive().optional(),
        residentGiB: z.number().positive().optional(),
        diskBackedGiB: z.number().nonnegative().optional(),
      })
      .optional(),
    endpoint: ModelHostEndpointSchema,
    hostedModels: z.array(ModelHostHostedModelSchema).min(1).max(1),
    extraArgs: z.array(z.string()).default([]),
    useProxy: z.boolean().optional(),
    restartPolicy: z.enum(["Always", "OnFailure", "Never"]).default("Always"),
    timeoutSeconds: z.number().int().positive().max(600).default(60),
    env: z.record(z.string(), z.string()).optional(),
    priority: z.number().int().min(0).max(100).optional(),
    // Opt-in for binding the engine to a non-loopback host. Deliberately NOT
    // .default(false): a defaulted key would be serialized into every manifest
    // the controller sends, and older remote agents reject unknown keys on
    // this strict schema. Absent means false.
    allowExternalBind: z.boolean().optional(),
    // Opt-in readiness probe (issue #220): engines that list their id on
    // /v1/models before they can serve (Gufo) declare a probe endpoint that
    // actually means "can serve". Absent means today's /v1/models behaviour.
    readiness: ModelHostReadinessSchema.optional(),
    // Opt-in argv0 basenames a llama-server-compatible fork may run under
    // (#516); recorded on the pid records and replaces the engine default in
    // identity checks. Deliberately NOT defaulted: absent by default, so it
    // is never serialized to older strict remote agents, and it is outside
    // the spec hash.
    binaryNames: z
      .array(
        z
          .string()
          .min(1)
          .regex(/^[^\s/\\]+$/, "binaryNames entries must be bare argv0 basenames"),
      )
      .min(1)
      .optional(),
    // #214: a secret ref (env:VAR, $VAR, file:, keychain:svc/acct)
    // resolved on the node at start; the value reaches llama-server only
    // as LLAMA_API_KEY in the child env — never argv, the manifest or
    // the spec hash. Qwen4 Splash uses SPLASH_API_KEY. Neither replaces
    // allowExternalBind. Deliberately NOT defaulted: absent keys are
    // never serialized to older strict remote agents. The hash tracks
    // the REF, so rotating the secret behind an unchanged ref needs an
    // explicit restart of the host. Until llamactl forwards the key, an
    // authenticated host still 401s — even over loopback — on
    // router/proxy traffic, kvstore upstreamSlots /props and /slots
    // save/restore, and residency llamacpp-sleep sleep/wake.
    // readiness.path is restricted to llama-server's unauthenticated
    // endpoints (enforced by apiKeyRefIssues above).
    apiKeyRef: z.string().min(1).optional(),
    artifactPrefetch: ArtifactPrefetchSchema.optional(),
    omlxCacheEpoch: z.int().nonnegative().optional(),
    omlxNativeResidency: z.literal("v0.8.4").optional(),
    omlxReclaimCheckpointCache: z.boolean().optional(),
    omlxReclaimPrefixCacheOnStop: z.boolean().optional(),
    splash: SplashLaunchPathsSchema.optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.artifactPrefetch !== undefined && !allowsArtifactPrefetch(spec)) {
      ctx.addIssue({
        code: "custom",
        path: ["artifactPrefetch"],
        message:
          "artifactPrefetch requires a llama.cpp hosted model without a model source override",
      });
    }
  })
  .superRefine((spec, ctx) => {
    const cacheIssue = omlxCacheIssue(spec);
    if (spec.resources?.diskBackedGiB !== undefined && spec.resources.residentGiB === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["resources", "diskBackedGiB"],
        message: "diskBackedGiB requires residentGiB (the resident admission charge)",
      });
    }
    if (spec.binaryNames !== undefined && spec.engine !== "llamacpp") {
      ctx.addIssue({
        code: "custom",
        path: ["binaryNames"],
        message: "binaryNames is only supported for engine llamacpp",
      });
    }
    if (spec.engine === "kapitsa") {
      for (const name of ["KAPITSA_HOME", "KAPITSA_NO_AUTO_UPDATE"]) {
        if (spec.env?.[name] !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["env", name],
            message: `${name} is owned by the Kapitsa adapter`,
          });
        }
      }
    }
    // #557: osmos 934b51b9 tools/serve/main.c — "--budget: GiB of experts and
    // dense weights in GPU memory"; residentGiB is the admission charge.
    const issues = [
      ...splashIssues(spec),
      ...apiKeyRefIssues(spec),
      ...hostedModelOmlxIssues(spec.engine, spec.hostedModels),
      ...(cacheIssue === undefined ? [] : [cacheIssue]),
      ...omlxNativeIssues(spec),
      ...libosmosBudgetIssues(spec),
    ];
    for (const issue of issues) {
      ctx.addIssue({ code: "custom", ...issue });
    }
  });

function splashIssues(
  spec: z.infer<typeof ModelHostSpecSchema>,
): { path: string[]; message: string }[] {
  const issues: { path: string[]; message: string }[] = [];
  if (spec.engine === "splash") {
    const model = spec.hostedModels[0];
    const invalid = {
      apiKeyRef: isSplashQwen(model?.rel) !== (spec.apiKeyRef !== undefined),
      splash: spec.splash === undefined,
      endpoint: spec.endpoint.host !== "127.0.0.1" || spec.allowExternalBind === true,
      extraArgs: spec.extraArgs.length > 0,
      env: spec.env !== undefined && Object.keys(spec.env).length > 0,
      readiness: spec.readiness !== undefined,
      hostedModels:
        model === undefined ||
        (model.rel !== SPLASH_MODEL_ID && !isSplashQwen(model.rel)) ||
        model.lora_path !== undefined ||
        model.dflash !== undefined,
    };
    for (const [field, refused] of Object.entries(invalid)) {
      if (refused)
        issues.push({
          path: [field],
          message: `Invalid ${field} for the fixed offline Splash launch profile`,
        });
    }
  } else if (spec.splash !== undefined) {
    issues.push({ path: ["splash"], message: "splash requires engine splash" });
  }
  return issues;
}

export const ModelHostManifestSchema = z
  .object({
    apiVersion: z.literal("llamactl/v1"),
    kind: z.literal("ModelHost"),
    metadata: z
      .object({
        name: z
          .string()
          .regex(
            /^[a-z0-9][-a-z0-9]{0,62}$/,
            "name must be lowercase alphanumeric with dashes, max 63 chars",
          ),
        labels: z.record(z.string(), z.string()).optional(),
        // Controller-side annotations (DF-02 eviction markers). Optional so
        // an unmarked host serializes byte-identical to before; they are
        // never sent to remote agents — startModelHostProcess strips them
        // from the wire manifest — and they stay outside the spec hash.
        annotations: z.record(z.string(), z.string()).optional(),
      })
      .strict(),
    spec: ModelHostSpecSchema,
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const annotations = manifest.metadata.annotations;
    if (annotations === undefined) return;
    if (
      manifest.spec.artifactPrefetch !== undefined &&
      annotations["llamactl.io/evict"] !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["metadata", "annotations", "llamactl.io/evict"],
        message: "artifactPrefetch activation cannot evict another workload",
      });
    }
    // llamactl.io/evict is legal ModelHost metadata (DF-02): a ModelHost can
    // name eviction victims. force-admit stays ModelRun-only because
    // ModelHost admission has no force override path. The evicted-by /
    // evicted-at markers and other keys are allowed.
    for (const key of ["llamactl.io/force-admit"] as const) {
      if (annotations[key] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["metadata", "annotations", key],
          message: `${key} is not yet supported for ModelHost manifests`,
        });
      }
    }
  });

export type ModelHostManifest = z.infer<typeof ModelHostManifestSchema>;
export type ModelHostSpec = z.infer<typeof ModelHostSpecSchema>;

export function modelHostAliases(spec: Pick<ModelHostSpec, "engine" | "hostedModels">): string[] {
  const model = spec.hostedModels[0];
  if (model === undefined) return [];
  return spec.engine === "splash" ? [model.rel] : [...new Set([model.rel, basename(model.rel)])];
}

// Mirrors LOOPBACK_HOSTS in packages/core/src/server.ts: hosts in this set
// are unreachable from outside the machine, so they need no opt-in.
const LOCAL_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * The first bind host on the ModelHost launch path that is not loopback:
 * `spec.endpoint.host` first, then every `--host <v>` / `--host=<v>` value in
 * `spec.extraArgs` (the engines append extraArgs after their own `--host`, so
 * a later occurrence wins on the command line too). Null when every candidate
 * is local.
 */
export function modelHostExternalBindHost(
  spec: Pick<ModelHostSpec, "endpoint" | "extraArgs">,
): string | null {
  const candidates: string[] = [spec.endpoint.host];
  for (let i = 0; i < spec.extraArgs.length; i += 1) {
    const token = spec.extraArgs[i];
    if (token === "--host") {
      const value = spec.extraArgs[i + 1];
      if (value !== undefined) candidates.push(value);
    } else if (token?.startsWith("--host=")) {
      candidates.push(token.slice("--host=".length));
    }
  }
  return candidates.find((host) => !LOCAL_BIND_HOSTS.has(host)) ?? null;
}

/**
 * Refusal message when the manifest would bind an unauthenticated engine to a
 * non-loopback host without `allowExternalBind: true`, else null.
 */
export function modelHostBindRefusal(manifest: ModelHostManifest): string | null {
  const host = modelHostExternalBindHost(manifest.spec);
  if (host === null) return null;
  if (manifest.spec.allowExternalBind === true) return null;
  return `refusing to bind ModelHost ${manifest.metadata.name} to ${host} without \`allowExternalBind: true\` in the workload spec`;
}

/**
 * Normalize a parsed `ModelHostSpec` so its optional `resources.expectedMemoryGiB`
 * is ABSENT rather than `undefined`. Zod's `.optional()` infers `number | undefined`,
 * but `computeModelHostSpecHash` (and other consumers) declare the field under
 * `exactOptionalPropertyTypes` as `{ expectedMemoryGiB?: number }`. Reconstructing
 * the object with a conditional-spread keeps the value JSON-identical (an undefined
 * property is dropped by `JSON.stringify` either way) while satisfying the type.
 *
 * `residentGiB` and `diskBackedGiB` are admission metadata and never enter the
 * hash: a resources object carrying only them normalizes to `{}`, so adding
 * either field to a host whose resources was `{}` leaves the hash byte-identical.
 * A host that never declared resources still omits the key (absent ≠ `{}`
 * downstream), and legacy `{}` / `{ expectedMemoryGiB }` outputs are unchanged.
 */
export function specForHash(
  spec: ModelHostSpec,
): Omit<ModelHostSpec, "resources"> & { resources?: { expectedMemoryGiB?: number } } {
  const { resources, ...rest } = spec;
  return {
    ...rest,
    ...(resources !== undefined
      ? {
          resources: {
            ...(resources.expectedMemoryGiB !== undefined
              ? { expectedMemoryGiB: resources.expectedMemoryGiB }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * Normalize a single parsed hosted-model entry into the engine-layer
 * `ModelHostHostedModel` shape. Zod's `.optional()` infers each optional as
 * `T | undefined`, but the engine interface (under exactOptionalPropertyTypes)
 * declares them as absent-or-present. Reconstructing with conditional-spreads
 * keeps the value runtime-identical (an undefined optional is equivalent to an
 * absent one for the engine boot path) while satisfying the stricter type.
 */
function normalizeHostedModel(m: ModelHostSpec["hostedModels"][number]): ModelHostHostedModel {
  const { dflash } = m;
  return {
    rel: m.rel,
    ...omitUndefined({ lora_path: m.lora_path }),
    ...(m.omlx !== undefined ? { omlx: omitUndefined(m.omlx) } : {}),
    ...(dflash !== undefined
      ? {
          dflash: {
            enabled: dflash.enabled,
            ...omitUndefined({
              dflash_enabled: dflash.dflash_enabled,
              dflash_draft_model: dflash.dflash_draft_model,
              dflash_draft_quant_enabled: dflash.dflash_draft_quant_enabled,
              dflash_draft_quant_weight_bits: dflash.dflash_draft_quant_weight_bits,
              dflash_draft_quant_activation_bits: dflash.dflash_draft_quant_activation_bits,
              dflash_draft_quant_group_size: dflash.dflash_draft_quant_group_size,
              dflash_max_ctx: dflash.dflash_max_ctx,
              dflash_in_memory_cache: dflash.dflash_in_memory_cache,
              dflash_in_memory_cache_max_entries: dflash.dflash_in_memory_cache_max_entries,
              dflash_in_memory_cache_max_bytes: dflash.dflash_in_memory_cache_max_bytes,
              dflash_ssd_cache: dflash.dflash_ssd_cache,
              dflash_draft_window_size: dflash.dflash_draft_window_size,
              dflash_draft_sink_size: dflash.dflash_draft_sink_size,
              dflash_verify_mode: dflash.dflash_verify_mode,
            }),
          },
        }
      : {}),
  };
}

/**
 * Normalize a parsed readiness probe into the engine-layer `ModelHostReadiness`
 * shape. Zod infers `expectJson` as `T | undefined`, but the engine interface
 * (under exactOptionalPropertyTypes) declares it absent-or-present.
 */
export function normalizeReadiness(
  readiness: ModelHostSpec["readiness"],
): ModelHostReadiness | undefined {
  if (readiness === undefined) return undefined;
  return {
    path: readiness.path,
    expectStatus: readiness.expectStatus,
    ...omitUndefined({ expectJson: readiness.expectJson }),
  };
}

/**
 * Normalize a parsed `ModelHostSpec` into the engine-layer `ModelHostSpecForEngine`
 * shape. Bridges the zod-inferred `T | undefined` optionals (hosted-model and
 * resources fields) to the engine interface's absent-or-present optionals.
 */
export function specForEngine(spec: ModelHostSpec): ModelHostSpecForEngine {
  const readiness = normalizeReadiness(spec.readiness);
  return {
    engine: spec.engine,
    binary: spec.binary,
    endpoint: spec.endpoint,
    hostedModels: spec.hostedModels.map(normalizeHostedModel),
    extraArgs: spec.extraArgs,
    timeoutSeconds: spec.timeoutSeconds,
    ...omitUndefined({ omlxCacheEpoch: spec.omlxCacheEpoch, splash: spec.splash }),
    ...(readiness !== undefined ? { readiness } : {}),
    ...(spec.resources !== undefined
      ? {
          resources: {
            ...(spec.resources.expectedMemoryGiB !== undefined
              ? { expectedMemoryGiB: spec.resources.expectedMemoryGiB }
              : {}),
          },
        }
      : {}),
  };
}
