import type { MachineProfile, SafetyTier } from "@llamactl/core";

import { env as envMod, presets, workloadRuntime } from "@llamactl/core";

import type { router as AppRouterType } from "../router.js";

import {
  residencyApplyProfileRefusal,
  type ResidencyApplyProfileResult,
} from "../residency/apply-profile.js";
import {
  RESIDENCY_CALIBRATION_KEY_TOOL,
  RESIDENCY_CONTROL_TOOL,
  residencyCalibrationKeyInput,
  residencyControlInput,
  type ResidencyControlResult,
} from "../residency/managed-operator-control.js";
import { nodeRunKnobScopeWarnings } from "../residency/procedures.js";
import {
  MANAGED_PROFILE_PROTOCOL_VERSION,
  RESIDENCY_APPLY_PROFILE_TOOL,
  residencyApplyProfileToolInput,
} from "../residency/profile-protocol.js";
import { nodeRunInertKnobWarnings } from "../workload/noderun-schema.js";
import { listNodeRuns } from "../workload/noderun-store.js";
import { parseManifestYaml } from "../workload/store.js";
import { appendOpsChatAudit, hashArguments } from "./audit.js";
import { compositeDryRunKnobWarnings } from "./composite-knob-warnings.js";

type PresetName = presets.PresetName;

/**
 * N.4 — Ops Chat tool dispatch. Maps an MCP-style tool name +
 * arguments to the equivalent tRPC procedure on the llamactl router
 * so the renderer's Ops Chat module can execute tool calls without
 * speaking MCP or booting the @llamactl/mcp server in-process.
 *
 * The mapping is intentionally flat and mechanical. Adding or
 * removing an MCP tool means updating the `KNOWN_OPS_CHAT_TOOLS` list
 * and the switch. The `opsChatToolCoverage` test asserts every tool
 * in `@llamactl/mcp`'s registry has a handler here, so drift fails
 * CI rather than silently 404ing operators.
 */

export type Caller = ReturnType<typeof AppRouterType.createCaller>;

/**
 * Tier classification drives the UI's approval flow. `read` tools can
 * auto-run; `mutation-dry-run-safe` shows a dry-run preview card before
 * the wet-run button unlocks; `mutation-destructive` additionally asks
 * the operator to confirm by typing the tool name.
 */
export type ToolTier = SafetyTier;

export type Surface = "mcp" | "ops-chat" | "planner";

const OPS_CHAT_AND_MCP_SURFACES = ["mcp", "ops-chat"] as const satisfies readonly Surface[];

const OPS_CHAT_MCP_PLANNER_SURFACES = [
  "mcp",
  "ops-chat",
  "planner",
] as const satisfies readonly Surface[];

/**
 * Capability registry for the Ops Chat surface: one typed `(name, tier,
 * surfaces)` list that the known-names list, the `OpsChatToolName` union,
 * and the `toolTier`/`toolSurfaces` classifiers are all derived from.
 * Co-locating each tool's approval tier and advertised surfaces with its
 * name gives a single place to add, re-tier, or expose a tool, replacing
 * parallel lists that previously had to be hand-kept in sync — the seed
 * of the cross-surface capability registry (audit Move #11). Surfaces
 * currently tracked: mcp, ops-chat, planner. Keep alphabetized so the
 * coverage test output stays readable.
 */
export const OPS_CHAT_TOOLS = [
  { name: "llamactl.bench.compare", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.bench.history", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.catalog.list", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.catalog.promote",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  {
    name: "llamactl.catalog.promoteDelete",
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  {
    name: "llamactl.composite.apply",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_MCP_PLANNER_SURFACES,
  },
  {
    name: "llamactl.composite.destroy",
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.composite.get", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.composite.list", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.cost.snapshot", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.env", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.node.add",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.node.budget", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.node.facts", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.node.ls", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.node.remove",
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.operator.plan", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.project.apply",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.project.get", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.project.index",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.project.list", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.project.remove",
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  {
    name: "llamactl.project.resolveRouting",
    tier: "read",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.promotions.list", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.rag.bench", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.rag.delete",
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.rag.listCollections", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.rag.pipeline.apply",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.rag.pipeline.draft", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.rag.pipeline.get", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.rag.pipeline.list", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.rag.pipeline.remove",
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  {
    name: "llamactl.rag.pipeline.run",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.rag.search", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.rag.store",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  {
    name: "llamactl.reconciler.kick",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  {
    name: RESIDENCY_APPLY_PROFILE_TOOL,
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: RESIDENCY_CALIBRATION_KEY_TOOL, tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.residency.cancelOperation",
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  {
    name: RESIDENCY_CONTROL_TOOL,
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.residency.evictIdle", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.residency.plan", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.residency.profiles", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.residency.status", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  { name: "llamactl.server.status", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
  {
    name: "llamactl.server.stop",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  {
    name: "llamactl.workload.apply",
    tier: "mutation-dry-run-safe",
    surfaces: OPS_CHAT_MCP_PLANNER_SURFACES,
  },
  {
    name: "llamactl.workload.delete",
    tier: "mutation-destructive",
    surfaces: OPS_CHAT_AND_MCP_SURFACES,
  },
  { name: "llamactl.workload.list", tier: "read", surfaces: OPS_CHAT_AND_MCP_SURFACES },
] as const satisfies readonly { name: string; tier: ToolTier; surfaces: readonly Surface[] }[];

export type OpsChatToolName = (typeof OPS_CHAT_TOOLS)[number]["name"];

/** Names this dispatch knows how to run (derived from the registry). */
export const KNOWN_OPS_CHAT_TOOLS: readonly OpsChatToolName[] = OPS_CHAT_TOOLS.map((t) => t.name);

const TIER_BY_NAME = new Map<OpsChatToolName, ToolTier>(
  OPS_CHAT_TOOLS.map((t): [OpsChatToolName, ToolTier] => [t.name, t.tier]),
);

const SURFACES_BY_NAME = new Map<OpsChatToolName, readonly Surface[]>(
  OPS_CHAT_TOOLS.map((t): [OpsChatToolName, readonly Surface[]] => [t.name, t.surfaces]),
);

export function toolTier(name: OpsChatToolName): ToolTier {
  return TIER_BY_NAME.get(name) ?? "read";
}

// Registry/coverage-only today: the `surfaces` dimension is parity-pinned
// by tests + consumed by the cross-package smoke test, but no production
// caller filters dispatch on it yet. Surface-gated dispatch is a future
// slice; until it lands, treat this reader as a registry signal, not a
// runtime gate.
export function toolSurfaces(name: OpsChatToolName): readonly Surface[] {
  return SURFACES_BY_NAME.get(name) ?? OPS_CHAT_AND_MCP_SURFACES;
}

/** Tool names of a given tier, derived from the registry — used to type
 *  the dispatch handler groups so each switch arm sees only its tier. */
type ToolNameOfTier<T extends ToolTier> = Extract<
  (typeof OPS_CHAT_TOOLS)[number],
  { tier: T }
>["name"];
type ReadToolName = ToolNameOfTier<"read">;
type MutationDryRunToolName = ToolNameOfTier<"mutation-dry-run-safe">;
type DestructiveToolName = ToolNameOfTier<"mutation-destructive">;

function isDestructiveTool(name: OpsChatToolName): name is DestructiveToolName {
  return TIER_BY_NAME.get(name) === "mutation-destructive";
}

function isMutationDryRunTool(name: OpsChatToolName): name is MutationDryRunToolName {
  return TIER_BY_NAME.get(name) === "mutation-dry-run-safe";
}

export interface OpsChatDispatchInput {
  name: string;
  arguments: Record<string, unknown>;
  dryRun: boolean;
}

export interface OpsChatDispatchResult {
  ok: boolean;
  name: string;
  tier: ToolTier | "unknown";
  durationMs: number;
  result?: unknown;
  error?: {
    code: string;
    message: string;
  };
}

function isKnown(name: string): name is OpsChatToolName {
  return (KNOWN_OPS_CHAT_TOOLS as readonly string[]).includes(name);
}

/**
 * Resolve a string to the `scope` enum catalog.list accepts. Anything
 * unexpected falls back to `'all'` — the operator's tool call might
 * have sent a loose string and catalog.list rejects anything else.
 */
function coerceScope(v: unknown): "all" | "builtin" | "custom" {
  if (v === "builtin" || v === "custom") return v;
  return "all";
}

/**
 * Narrow `{profile, preset, rel}` shape used by the catalog.promote
 * family. Throws on missing keys so the dispatch surfaces a clean
 * validation error rather than a cryptic Zod message.
 */
function requireString(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`missing required argument: ${key}`);
  }
  return v;
}

/**
 * Part of #518: the routing stage to attach to a row — the catalog stage
 * overlaid by qualification `applied` and `pin` overrides, read from
 * `workloadRuntime.catalogQualificationStages`. Dispatch runs in the router
 * process (`operatorRunTool` uses `router.createCaller`), so the env resolved
 * here is the same one the procedure resolves. Only `experimental` (served on
 * an exact pin only) and `degraded` (demoted behind healthy candidates) change
 * how a consumer must read a row, so every other stage and an unmapped rel
 * yield `{}` and leave the row byte-identical. The key is a consumer signal
 * only; it never changes resolution. Parity targets: MCP `promotions.list`
 * (#1057), `bench.history` (#1064), `catalog.promote`/`catalog.promoteDelete`
 * (#1107), `workload.list` (#1081), `catalog.list` (#1133) and MCP
 * `server.status` (#1266), MCP `workload.apply` dry-run (#1276) and MCP
 * `composite.apply` dry-run (#1404), MCP `composite.get` (#1459).
 */
function stageFlag(
  stages: ReadonlyMap<string, string>,
  rel: string,
): { qualificationStage?: "experimental" | "degraded" } {
  const stage = stages.get(rel);
  if (stage === "experimental" || stage === "degraded") return { qualificationStage: stage };
  return {};
}

/**
 * Part of #518: the rel a workload manifest names, mirroring MCP's
 * `dryRunManifestRel` (packages/mcp/src/tools/mutations.ts, #1276) exactly:
 * a ModelRun's `spec.target.value` without checking `target.kind`, or a
 * ModelHost's first `hostedModels` rel. Unparseable manifests and shapes
 * that name no rel yield `undefined`.
 */
function dryRunManifestRel(yaml: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = parseManifestYaml(yaml);
  } catch {
    return undefined;
  }
  const record = asRecord(parsed);
  if (record === null) return undefined;
  const spec = asRecord(record["spec"]);
  if (spec === null) return undefined;
  if (record["kind"] === "ModelHost") {
    const hosted = spec["hostedModels"];
    const rel = Array.isArray(hosted) ? asRecord(hosted[0])?.["rel"] : undefined;
    return typeof rel === "string" ? rel : undefined;
  }
  const value = asRecord(spec["target"])?.["value"];
  return typeof value === "string" ? value : undefined;
}

/**
 * Part of #518: the qualificationStage flag for a workload.apply dry-run
 * preview, mirroring MCP workload.apply (#1276). The manifest's rel is
 * matched exactly against catalogQualificationStages, so an alias target
 * carries the alias string, which matches no catalog rel. Signal only.
 */
function workloadApplyDryRunFlag(yaml: string): {
  qualificationStage?: "experimental" | "degraded";
} {
  const rel = dryRunManifestRel(yaml);
  if (rel === undefined) return {};
  return stageFlag(workloadRuntime.catalogQualificationStages(envMod.resolveEnv()), rel);
}

/**
 * Part of #519: the knob-scope and inert-knob warnings for a workload.apply
 * dry-run preview, mirroring the warning rules of MCP workload.apply
 * (#1318/#1395). Unlike MCP, which validates the manifest first, Ops Chat
 * reads the unvalidated manifest off the raw spec (schema defaults enabled
 * true, gateway false); warnings come from the dispatching process's local
 * NodeRun store, and an unreadable store or unparseable YAML yields no
 * warnings. Advisory top-level fields only — `wouldApply` and the wet path
 * never carry them, and nothing is refused.
 */
function workloadApplyDryRunKnobWarnings(yaml: string): {
  knobScopeWarnings?: string[];
  inertKnobWarnings?: string[];
} {
  let parsed: unknown;
  try {
    parsed = parseManifestYaml(yaml);
  } catch {
    return {};
  }
  const record = asRecord(parsed);
  if (record === null) return {};
  const spec = asRecord(record["spec"]);
  const node = spec?.["node"];
  if (spec === null || typeof node !== "string" || node === "") return {};
  const kind = record["kind"];
  const counted =
    spec["enabled"] !== false &&
    (kind === "ModelRun" ? spec["gateway"] !== true : kind === "ModelHost");
  if (!counted) return {};
  try {
    const runs = listNodeRuns();
    const knobScopeWarnings = nodeRunKnobScopeWarnings(node, runs);
    const selected = runs.find((run) => run.metadata.name === node);
    const inertKnobWarnings = selected !== undefined ? nodeRunInertKnobWarnings(selected) : [];
    return {
      ...(knobScopeWarnings.length > 0 ? { knobScopeWarnings } : {}),
      ...(inertKnobWarnings.length > 0 ? { inertKnobWarnings } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Part of #518: the rel-targeting workloads of a bare composite manifest,
 * walking `spec.workloads` in manifest order. Only entries with a string
 * `spec.node` and a rel target carrying a string value count; alias targets
 * and malformed entries are skipped. Shared by the composite.apply dry run
 * (#1404) and composite.get (#1459).
 */
function compositeManifestRelTargets(manifest: unknown): { name: string; rel: string }[] {
  const spec = asRecord(asRecord(manifest)?.["spec"]);
  const workloads = spec === null ? undefined : spec["workloads"];
  if (!Array.isArray(workloads)) return [];
  const targets: { name: string; rel: string }[] = [];
  for (const entry of workloads) {
    const workload = asRecord(entry);
    const target = workload === null ? null : asRecord(workload["target"]);
    const node = workload?.["node"];
    if (target?.["kind"] !== "rel" || typeof node !== "string") continue;
    const value = target["value"];
    if (typeof value === "string") targets.push({ name: node, rel: value });
  }
  return targets;
}

/**
 * Part of #518: the qualificationStage rows for a composite.apply dry-run
 * preview, mirroring MCP compositeWorkloadQualificationStages (#1404) and the
 * `llamactl composite apply --dry-run` flag (#1339). Flags every workload
 * whose target is a rel at stage `experimental` or `degraded`; `name` is the
 * workload's `spec.node`, mirroring `workloadRefName` in
 * packages/remote/src/composite/schema.ts. Alias targets and other stages
 * add nothing, and a missing or malformed manifest yields `[]` without
 * resolving env. Signal only.
 */
function compositeManifestQualificationStages(
  manifest: unknown,
): { name: string; rel: string; qualificationStage: "experimental" | "degraded" }[] {
  const targets = compositeManifestRelTargets(manifest);
  if (targets.length === 0) return [];
  const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
  const flags: { name: string; rel: string; qualificationStage: "experimental" | "degraded" }[] =
    [];
  for (const { name, rel } of targets) {
    const flag = stageFlag(stages, rel);
    if (flag.qualificationStage !== undefined) {
      flags.push({ name, rel, qualificationStage: flag.qualificationStage });
    }
  }
  return flags;
}

function compositeDryRunQualificationStages(
  result: unknown,
): { name: string; rel: string; qualificationStage: "experimental" | "degraded" }[] {
  return compositeManifestQualificationStages(asRecord(result)?.["manifest"]);
}

/**
 * Part of #518: a composite.get result with `workloadQualificationStages`
 * added when any rel-targeted workload is at stage `experimental` or
 * `degraded`. A null result and an unflagged manifest pass through unchanged.
 */
function compositeGetWithQualificationStages<T extends object>(
  result: T | null,
):
  | T
  | null
  | (T & { workloadQualificationStages: ReturnType<typeof compositeManifestQualificationStages> }) {
  if (result === null) return result;
  const flags = compositeManifestQualificationStages(result);
  return flags.length === 0 ? result : { ...result, workloadQualificationStages: flags };
}

async function runCompositeApply(
  caller: Caller,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<unknown> {
  const result = await caller.compositeApply({
    manifestYaml: requireString(args, "manifestYaml"),
    dryRun,
  });
  if (!dryRun || asRecord(result)?.["dryRun"] !== true) return result;
  const warnings = compositeDryRunKnobWarnings(result);
  const flags = compositeDryRunQualificationStages(result);
  if (
    warnings.knobScopeWarnings === undefined &&
    warnings.inertKnobWarnings === undefined &&
    flags.length === 0
  ) {
    return result;
  }
  return {
    ...result,
    ...warnings,
    ...(flags.length > 0 ? { workloadQualificationStages: flags } : {}),
  };
}

function buildBenchHistoryInput(args: Record<string, unknown>): { rel?: string; limit?: number } {
  const opts: { rel?: string; limit?: number } = {};
  if (typeof args["rel"] === "string") opts.rel = args["rel"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  return opts;
}

function buildRagSearchInput(args: Record<string, unknown>): Parameters<Caller["ragSearch"]>[0] {
  const payload: Parameters<Caller["ragSearch"]>[0] = {
    node: requireString(args, "node"),
    query: requireString(args, "query"),
    topK: typeof args["topK"] === "number" ? args["topK"] : 10,
  };
  if (args["filter"] && typeof args["filter"] === "object") {
    payload.filter = args["filter"] as Record<string, unknown>;
  }
  if (typeof args["collection"] === "string") {
    payload.collection = args["collection"];
  }
  return payload;
}

function buildRagPipelineDraftInput(
  args: Record<string, unknown>,
): Parameters<Caller["ragPipelineDraft"]>[0] {
  const payload: Parameters<Caller["ragPipelineDraft"]>[0] = {
    description: typeof args["description"] === "string" ? args["description"] : "",
  };
  if (Array.isArray(args["availableRagNodes"])) {
    payload.availableRagNodes = args["availableRagNodes"] as string[];
  }
  if (typeof args["defaultRagNode"] === "string") {
    payload.defaultRagNode = args["defaultRagNode"];
  }
  if (typeof args["nameOverride"] === "string") {
    payload.nameOverride = args["nameOverride"];
  }
  return payload;
}

async function executeReadTool(
  caller: Caller,
  name: ReadToolName,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "llamactl.env":
      return await caller.env();
    case "llamactl.server.status": {
      // #518: same signal as MCP server.status (#1266); the stage is read only for a running rel.
      const status = await caller.serverStatus({ workload: requireString(args, "workload") });
      if (status.rel === null) return status;
      return {
        ...status,
        ...stageFlag(workloadRuntime.catalogQualificationStages(envMod.resolveEnv()), status.rel),
      };
    }
    case "llamactl.node.ls":
      return await caller.nodeList();
    case "llamactl.node.facts":
      return await caller.nodeFacts();
    case "llamactl.node.budget":
      return await caller.nodeBudget({ node: requireString(args, "node") });
    case RESIDENCY_CALIBRATION_KEY_TOOL:
      return await caller.residencyCalibrationKey(residencyCalibrationKeyInput.parse(args));
    case "llamactl.residency.status":
      // #284 (DF-11): includeGenerations is forwarded only when it is literally true,
      // matching the CLI --include-generations flag. The router returns generations only
      // for a node the serving owner owns, and the read never takes a lease or wakes a model.
      return await caller.residencyStatus({
        node: requireString(args, "node"),
        ...(args["includeGenerations"] === true ? { includeGenerations: true } : {}),
      });
    case "llamactl.residency.evictIdle":
      // Supplying targets would turn the preview into an eviction.
      return await caller.residencyEvictIdle({ node: requireString(args, "node") });
    case "llamactl.residency.plan":
      return await caller.residencyPlan({
        node: requireString(args, "node"),
        to: requireString(args, "to"),
        ...(typeof args["from"] === "string" && args["from"] !== "" ? { from: args["from"] } : {}),
      });
    // #284 (DF-11): read-only projection of residencyProfiles; forwards only node.
    case "llamactl.residency.profiles":
      return await caller.residencyProfiles({ node: requireString(args, "node") });
    case "llamactl.promotions.list":
      // #518: reuse core's row transform so the flags match MCP's tool and the
      // CLI's text output; unflagged rows stay plain copies.
      return presets.flagPromotionStages(
        await caller.promotions(),
        workloadRuntime.catalogQualificationStages(envMod.resolveEnv()),
      );
    // #518: same signal as MCP `workload.list` (#1081) and `catalog.list`
    // (#1133) — the router procedures stay unflagged and the dispatch adds the
    // key per row, matched by rel, so an alias-targeted ModelRun is not flagged.
    case "llamactl.workload.list": {
      const rows = await caller.workloadList();
      const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
      return rows.map((row) => ({ ...row, ...stageFlag(stages, row.rel) }));
    }
    case "llamactl.catalog.list": {
      const rows = await caller.catalogList(coerceScope(args["scope"]));
      const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
      return rows.map((row) => ({ ...row, ...stageFlag(stages, row.rel) }));
    }
    case "llamactl.bench.compare":
      return await caller.benchCompare({
        classFilter:
          (args["classFilter"] as
            | "all"
            | "reasoning"
            | "multimodal"
            | "general"
            | "custom"
            | undefined) ?? "all",
        scopeFilter: (args["scopeFilter"] as string | undefined) ?? "all",
      });
    case "llamactl.bench.history": {
      // #518: flag by rel, legacy rows included; order, filter and limit
      // come from the procedure untouched.
      const rows = await caller.benchHistory(buildBenchHistoryInput(args));
      const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
      return rows.map((row) => ({ ...row, ...stageFlag(stages, row.rel) }));
    }
    case "llamactl.cost.snapshot":
      return await caller.costSnapshot({
        days: typeof args["days"] === "number" ? args["days"] : 7,
      });
    case "llamactl.operator.plan":
      // Surface the router's operatorPlan verbatim; the UI passes
      // goal/context/history unchanged. Callers that skip these
      // still get a useful error from Zod.
      return await caller.operatorPlan(args as unknown as Parameters<Caller["operatorPlan"]>[0]);
    case "llamactl.rag.search":
      return await caller.ragSearch(buildRagSearchInput(args));
    case "llamactl.rag.listCollections":
      return await caller.ragListCollections({
        node: requireString(args, "node"),
      });
    case "llamactl.composite.list":
      return await caller.compositeList();
    case "llamactl.composite.get":
      // #518: mirrors MCP composite.get (#1459) and the composite.apply dry
      // run — signal only; the procedure, the stored manifest and routing
      // stay untouched.
      return compositeGetWithQualificationStages(
        await caller.compositeGet({ name: requireString(args, "name") }),
      );
    case "llamactl.rag.bench":
      // Read-only — bench only calls ragSearch under the hood,
      // doesn't write anywhere. No dry-run branch makes sense
      // (the whole thing is effectively a dry run against the
      // collection).
      return await caller.ragBench({
        manifestYaml: requireString(args, "manifestYaml"),
      });
    case "llamactl.rag.pipeline.list":
      return await caller.ragPipelineList();
    case "llamactl.rag.pipeline.get":
      return await caller.ragPipelineGet({
        name: requireString(args, "name"),
      });
    case "llamactl.rag.pipeline.draft":
      return await caller.ragPipelineDraft(buildRagPipelineDraftInput(args));
    case "llamactl.project.list":
      return await caller.projectList();
    case "llamactl.project.get":
      return await caller.projectGet({
        name: requireString(args, "name"),
      });
    case "llamactl.project.resolveRouting":
      return await caller.projectResolveRouting({
        project: requireString(args, "project"),
        taskKind: requireString(args, "taskKind"),
      });
  }
}

/**
 * Shared dry-run gate: surface the intended payload instead of
 * mutating when `dryRun` is set; otherwise run the real call.
 */
async function dryRunOr(
  dryRun: boolean,
  preview: Record<string, unknown>,
  run: () => Promise<unknown>,
): Promise<unknown> {
  if (dryRun) return preview;
  return await run();
}

async function runServerStopDryRun(
  caller: Caller,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<unknown> {
  const workload = requireString(args, "workload");
  const graceSeconds = typeof args["graceSeconds"] === "number" ? args["graceSeconds"] : undefined;
  return await dryRunOr(
    dryRun,
    { dryRun: true, wouldStop: { workload, graceSeconds: graceSeconds ?? null } },
    async (): Promise<unknown> =>
      await caller.serverStop(
        graceSeconds === undefined ? { workload } : { workload, graceSeconds },
      ),
  );
}

/**
 * Part of #518: mirrors MCP composite.destroy (#1486) and
 * `llamactl composite destroy --dry-run` (#1477); signal only.
 */
async function runCompositeDestroy(
  caller: Caller,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<unknown> {
  const name = requireString(args, "name");
  const result = await caller.compositeDestroy({
    name,
    dryRun,
    purgeVolumes: (args["purgeVolumes"] as boolean | undefined) ?? false,
  });
  if (!dryRun || asRecord(result)?.["dryRun"] !== true) return result;
  let flags: ReturnType<typeof compositeDryRunQualificationStages>;
  try {
    flags = compositeDryRunQualificationStages({ manifest: await caller.compositeGet({ name }) });
  } catch {
    flags = [];
  }
  return flags.length === 0 ? result : { ...result, workloadQualificationStages: flags };
}

async function executeMutationDryRunTool(
  caller: Caller,
  name: MutationDryRunToolName,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<unknown> {
  switch (name) {
    case "llamactl.catalog.promote": {
      const payload = {
        profile: requireString(args, "profile") as MachineProfile,
        preset: requireString(args, "preset") as PresetName,
        rel: requireString(args, "rel"),
      };
      const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
      // #518: the procedure still owns writes and experimental refusals; this
      // layer only annotates the preview and returned rows.
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldWrite: { ...payload, ...stageFlag(stages, payload.rel) } },
        async (): Promise<unknown> =>
          presets.flagPromotionStages(await caller.promote(payload), stages),
      );
    }
    case "llamactl.node.add":
      // No wet-run probe so dry-run just echoes the intended call.
      return await dryRunOr(
        dryRun,
        {
          dryRun: true,
          wouldRegister: {
            name: requireString(args, "name"),
            bootstrapLength: typeof args["bootstrap"] === "string" ? args["bootstrap"].length : 0,
          },
        },
        async (): Promise<unknown> =>
          await caller.nodeAdd({
            name: requireString(args, "name"),
            bootstrap: requireString(args, "bootstrap"),
            ...(typeof args["force"] === "boolean" ? { force: args["force"] } : {}),
          }),
      );
    case "llamactl.rag.store": {
      const node = requireString(args, "node");
      const documents = Array.isArray(args["documents"])
        ? (args["documents"] as {
            id: string;
            content: string;
            metadata?: Record<string, unknown>;
            vector?: number[];
          }[])
        : [];
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldStore: { node, count: documents.length } },
        async (): Promise<unknown> => {
          const payload: Parameters<Caller["ragStore"]>[0] = {
            node,
            documents: documents,
          };
          if (typeof args["collection"] === "string") {
            payload.collection = args["collection"];
          }
          return await caller.ragStore(payload);
        },
      );
    }
    case "llamactl.composite.apply":
      // The composite procedure supports dry-run natively (it
      // returns `{ dryRun: true, manifest, order, impliedEdges }`)
      // so we just forward the flag — no synthesized preview at
      // this layer. Part of #518: the dry-run result is also
      // annotated with workloadQualificationStages — see
      // compositeDryRunQualificationStages. Part of #519: the dry-run
      // result also carries knobScopeWarnings / inertKnobWarnings — see
      // compositeDryRunKnobWarnings.
      return await runCompositeApply(caller, args, dryRun);
    case "llamactl.rag.pipeline.apply": {
      // Apply is idempotent — writing the spec.yaml is safe. Dry
      // run only parses + validates without touching disk.
      const manifestYaml = requireString(args, "manifestYaml");
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldApply: { bytes: manifestYaml.length } },
        async (): Promise<unknown> => await caller.ragPipelineApply({ manifestYaml }),
      );
    }
    case "llamactl.rag.pipeline.run":
      // The underlying procedure supports dry-run natively — it
      // walks fetch + transform + journal without calling
      // `adapter.store`. Forward the flag verbatim.
      return await caller.ragPipelineRun({
        name: requireString(args, "name"),
        dryRun,
      });
    case "llamactl.project.apply": {
      // projectApply is idempotent — writing projects.yaml is safe.
      // Dry run only parses + validates without touching disk.
      const manifestYaml = requireString(args, "manifestYaml");
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldApply: { bytes: manifestYaml.length } },
        async (): Promise<unknown> => await caller.projectApply({ manifestYaml }),
      );
    }
    case "llamactl.project.index": {
      // Generates + applies the auto-wired RagPipeline manifest.
      // Dry run surfaces the intended pipeline name without
      // invoking ragPipelineApply.
      const name = requireString(args, "name");
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldIndex: { project: name, pipelineName: `project-${name}` } },
        async (): Promise<unknown> => await caller.projectIndex({ name }),
      );
    }
    case "llamactl.workload.apply": {
      // workloadApply validates + applies + persists; it has no native
      // dry-run, so the preview reports the manifest byte length. Part of
      // #518: the dry-run preview also carries qualificationStage off
      // catalogQualificationStages() — see workloadApplyDryRunFlag. Part of
      // #519: the dry-run preview also carries the top-level knobScopeWarnings
      // and inertKnobWarnings lists — see workloadApplyDryRunKnobWarnings.
      // The wet path never carries either field. Part of #519: a wet apply
      // the NodeRun residency policy refused maps to `apply_refused` — see
      // opsChatResidencyPolicyRefusal, and for the thrown shape of the same
      // refusal see opsChatThrownResidencyPolicyRefusal.
      const yaml = requireString(args, "yaml");
      if (dryRun) {
        const flag = workloadApplyDryRunFlag(yaml);
        return {
          dryRun: true,
          wouldApply: { bytes: yaml.length, ...flag },
          ...workloadApplyDryRunKnobWarnings(yaml),
        };
      }
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldApply: { bytes: yaml.length } },
        async (): Promise<unknown> => await caller.workloadApply({ yaml }),
      );
    }
    case "llamactl.reconciler.kick":
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldReconcile: true },
        async (): Promise<unknown> => await caller.reconcilerKick(),
      );
    case "llamactl.server.stop":
      return await runServerStopDryRun(caller, args, dryRun);
  }
}

async function runResidencyControl(
  caller: Caller,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<ResidencyControlResult> {
  const input = residencyControlInput.parse({ ...args, dryRun });
  if (!dryRun && !input.confirm) {
    return {
      ok: false,
      action: input.action,
      node: input.node,
      workload: input.workload,
      reason: "ConfirmationRequired",
    };
  }
  return await caller.residencyControl(input);
}

async function runResidencyApplyProfile(
  caller: Caller,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<ResidencyApplyProfileResult> {
  const { managed, ...input } = residencyApplyProfileToolInput.parse({ ...args, dryRun });
  if (!dryRun && !input.confirm) {
    return residencyApplyProfileRefusal({
      node: input.node,
      to: input.to,
      from: input.from ?? null,
      reason: "ConfirmationRequired",
      detail: "a wet profile switch requires confirm: true",
    });
  }
  return managed
    ? await caller.residencyApplyManagedProfile({
        ...input,
        version: MANAGED_PROFILE_PROTOCOL_VERSION,
      })
    : await caller.residencyApplyProfile(input);
}

async function executeMutationDestructiveTool(
  caller: Caller,
  name: DestructiveToolName,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<unknown> {
  switch (name) {
    case RESIDENCY_APPLY_PROFILE_TOOL:
      return await runResidencyApplyProfile(caller, args, dryRun);
    case "llamactl.residency.cancelOperation": {
      // #284 (DF-11): the cancel is process-local — it reaches only profile
      // switches running in the process that hosts this router caller. The dry
      // run sends the read-only residencyCancelOperationPreview query in that
      // process; it never delivers the abort or creates the store, and it
      // reports the same outcomes as the CLI --dry-run and MCP dryRun preview.
      const operationId = requireString(args, "operationId");
      if (dryRun) {
        return await caller.residencyCancelOperationPreview({ operationId });
      }
      return await caller.residencyCancelOperation({ operationId, confirm: true });
    }
    case RESIDENCY_CONTROL_TOOL:
      return await runResidencyControl(caller, args, dryRun);
    case "llamactl.catalog.promoteDelete": {
      const payload = {
        profile: requireString(args, "profile") as MachineProfile,
        preset: requireString(args, "preset") as PresetName,
      };
      const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
      // #518: the removal preview has no rel to annotate; only the wet rows
      // can carry the stage flag.
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldRemove: payload },
        async (): Promise<unknown> =>
          presets.flagPromotionStages(await caller.promoteDelete(payload), stages),
      );
    }
    case "llamactl.workload.delete": {
      const payload = {
        name: requireString(args, "name"),
        keepRunning: typeof args["keepRunning"] === "boolean" ? args["keepRunning"] : false,
      };
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldDelete: payload },
        async (): Promise<unknown> => await caller.workloadDelete(payload),
      );
    }
    case "llamactl.node.remove": {
      const payload = { name: requireString(args, "name") };
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldRemove: payload },
        async (): Promise<unknown> => await caller.nodeRemove(payload),
      );
    }
    case "llamactl.rag.delete": {
      const node = requireString(args, "node");
      const ids = Array.isArray(args["ids"]) ? (args["ids"] as string[]) : [];
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldDelete: { node, ids } },
        async (): Promise<unknown> => {
          const payload: Parameters<Caller["ragDelete"]>[0] = { node, ids };
          if (typeof args["collection"] === "string") {
            payload.collection = args["collection"];
          }
          return await caller.ragDelete(payload);
        },
      );
    }
    case "llamactl.composite.destroy":
      // Like compositeApply, the procedure handles dry-run
      // natively — forward the flag. `purgeVolumes` is the
      // operator-initiated opt-in for wiping storage alongside
      // the container; default false so re-apply is data-safe.
      // Part of #518: the dry-run result is also annotated with
      // workloadQualificationStages — see runCompositeDestroy.
      return await runCompositeDestroy(caller, args, dryRun);
    case "llamactl.rag.pipeline.remove": {
      const payload = { name: requireString(args, "name") };
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldRemove: payload },
        async (): Promise<unknown> => await caller.ragPipelineRemove(payload),
      );
    }
    case "llamactl.project.remove": {
      // Matches ragPipelineRemove semantics — never touches the
      // already-indexed data in the rag node. Re-indexing requires
      // `project add` + `project index` again.
      const payload = { name: requireString(args, "name") };
      return await dryRunOr(
        dryRun,
        { dryRun: true, wouldRemove: payload },
        async (): Promise<unknown> => await caller.projectRemove(payload),
      );
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

function activeIdsSuffix(ids: string[]): string {
  if (ids.length === 0) return "";
  return `: ${ids.join(", ")}`;
}

function stringEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function recordEntries(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is Record<string, unknown> => asRecord(entry) !== null);
}

// Condition reasons a node writes when its stop fence refused the work an
// apply asked for: the restart itself, and eviction teardown that could not
// stop the victim. `EvictStopFailed` and friends are ordinary failures, not
// fence refusals, so they stay out of this set (#520). `EvictStopRefused` is
// excluded too: eviction writes it for a `stopped: false` reply with no
// recognised fence reason (no lease or session refusal), so it cannot be
// attributed to the stop fence and is reported as a plain eviction failure.
const APPLY_FENCE_REASONS = new Set([
  "StopRefused",
  "EvictVictimBusy",
  "EvictSessionActive",
  "EvictSessionUnknown",
]);

// The NodeRun spec.residency evict gates written by checkEvictMinResidency
// and checkEvictSwitchCooldown in packages/remote/src/workload/apply.ts.
// They are not stop-fence refusals, so they stay out of APPLY_FENCE_REASONS
// and opsChatStopRefusal (Part of #519).
const EVICT_RESIDENCY_POLICY_REASONS = new Set([
  "EvictMinResidency",
  "EvictMinResidencyUnknown",
  "EvictCooldown",
  "EvictCooldownUnknown",
]);

// The thrown shape of the same refusals: `evictRefusalMessage`'s text, which
// the router throws verbatim instead of returning a status on a wet apply
// (#519). The why group is greedy so a why carrying its own '; ' clause still
// leaves the fixed suffix boundary intact.
const THROWN_EVICT_REFUSAL_RE =
  /^refusing to evict '[^']*': ([\s\S]*); no eviction, stop, or start was attempted$/;

// Ordered, anchored why patterns for the four residency-policy refusals,
// mapping a thrown why to the condition reason it was written as
// (packages/remote/src/workload/apply.ts). Mirrors PR #1489's
// THROWN_EVICT_WHY_PATTERNS in packages/mcp/src/tools/mutations.ts; keep the
// regex texts identical so the two surfaces agree.
const THROWN_EVICT_WHY_PATTERNS: readonly [RegExp, string][] = [
  [
    /^it has been ready for \d+s, under the node's minResidencySeconds of \d+; retry in \d+s$/,
    "EvictMinResidency",
  ],
  [/^its residency readiness could not be verified \([\s\S]*\)$/, "EvictMinResidencyUnknown"],
  [
    /^the node's last profile switch was \d+s ago, under the node's switchCooldownSeconds of \d+; retry in \d+s$/,
    "EvictCooldown",
  ],
  [/^its node's last profile switch could not be verified \([\s\S]*\)$/, "EvictCooldownUnknown"],
];

function conditionSuffix(message: unknown): string {
  return typeof message === "string" && message !== "" ? `: ${message}` : "";
}

/**
 * First `False` apply status condition whose reason names the node stop
 * fence. Every entry is scanned, not just the head: the preserved-running
 * eviction shape leads with `Applied=True/unchanged`.
 */
function applyFenceCondition(
  result: Record<string, unknown>,
): { reason: string; suffix: string } | null {
  const status = asRecord(result["status"]);
  for (const condition of recordEntries(status?.["conditions"])) {
    if (condition["status"] !== "False") continue;
    const reason = condition["reason"];
    if (typeof reason !== "string" || !APPLY_FENCE_REASONS.has(reason)) continue;
    return { reason, suffix: conditionSuffix(condition["message"]) };
  }
  return null;
}

/**
 * Pure refusal detector: given a tool name and its raw result,
 * returns a structured refusal envelope when the result matches
 * a node stop-fence refusal pattern, or null otherwise. A dry-run
 * preview never matches because its payload has no `refused`, no
 * `ok: false` with an `error` string, no `manifestPreserved`, and no
 * `status` conditions.
 */
export function opsChatStopRefusal(
  name: OpsChatToolName,
  args: Record<string, unknown>,
  result: unknown,
): { code: string; message: string } | null {
  // Keep the operator-facing codes stable: 'stop_refused', 'delete_refused',
  // 'destroy_refused', and 'apply_refused'.
  const record = asRecord(result);
  if (record === null) return null;

  if (name === "llamactl.server.stop") {
    const refused = asRecord(record["refused"]);
    const reason = refused?.["reason"];
    if (typeof reason !== "string") return null;
    const ids = stringEntries(refused?.["active"]);
    const suffix = activeIdsSuffix(ids);
    return {
      code: "stop_refused",
      message: `serverStop refused by the node stop fence (${reason}${suffix}); nothing was stopped`,
    };
  }

  if (name === "llamactl.workload.delete") {
    const error = record["error"];
    if (record["ok"] !== false || typeof error !== "string") return null;
    return {
      code: "delete_refused",
      message: `workloadDelete refused: ${error}`,
    };
  }

  if (name === "llamactl.composite.destroy") {
    if (record["manifestPreserved"] !== true) return null;
    const compositeName = String(args["name"]);
    return {
      code: "destroy_refused",
      message: `composite/${compositeName} not destroyed: a workload stop was refused; manifest preserved`,
    };
  }

  // The workloadApply procedure returns no `error` field, so a fenced restart
  // or eviction reads as a plain `unchanged`/`pending` result unless the
  // status conditions are inspected (#520).
  const fence = name === "llamactl.workload.apply" ? applyFenceCondition(record) : null;
  if (fence !== null) {
    return {
      code: "apply_refused",
      message: `workloadApply refused by the node stop fence (${fence.reason})${fence.suffix}`,
    };
  }

  return null;
}

/**
 * #519: the workloadApply residency-policy evict refusals (the NodeRun
 * spec.residency gates) map to the same `apply_refused` envelope MCP's
 * workloadApplyToolResult writes, so the wet apply reads as a failed run.
 */
export function opsChatResidencyPolicyRefusal(
  name: OpsChatToolName,
  result: unknown,
): { code: string; message: string } | null {
  if (name !== "llamactl.workload.apply") return null;
  const record = asRecord(result);
  if (record === null) return null;
  const status = asRecord(record["status"]);
  for (const condition of recordEntries(status?.["conditions"])) {
    if (condition["status"] !== "False") continue;
    const reason = condition["reason"];
    if (typeof reason !== "string" || !EVICT_RESIDENCY_POLICY_REASONS.has(reason)) continue;
    return {
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (${reason})${conditionSuffix(condition["message"])}`,
    };
  }
  return null;
}

/**
 * Part of #519: the router's `applyAgentWorkload` (packages/remote/src/router.ts)
 * throws these residency-policy evict refusals as
 * `TRPCError(INTERNAL_SERVER_ERROR, result.error)` on a wet apply, for
 * ModelRun and ModelHost alike, so the returned-status mapping
 * (opsChatResidencyPolicyRefusal) never sees them. Map a thrown refusal
 * whose why is one of the four residency-policy whys back to the same
 * `apply_refused` envelope; any other thrown error keeps its own code.
 */
export function opsChatThrownResidencyPolicyRefusal(
  name: OpsChatToolName,
  error: unknown,
): { code: string; message: string } | null {
  if (name !== "llamactl.workload.apply") return null;
  if (!(error instanceof Error)) return null;
  const match = THROWN_EVICT_REFUSAL_RE.exec(error.message);
  if (match === null) return null;
  const why = match[1] ?? "";
  for (const [pattern, reason] of THROWN_EVICT_WHY_PATTERNS) {
    if (!pattern.test(why)) continue;
    if (!EVICT_RESIDENCY_POLICY_REASONS.has(reason)) continue;
    return {
      code: "apply_refused",
      message: `workloadApply refused by the residency policy (${reason}): ${error.message}`,
    };
  }
  return null;
}

function residencyToolRefusal(
  name: OpsChatToolName,
  args: Record<string, unknown>,
  result: unknown,
): { code: string; message: string } | null {
  const record = asRecord(result);
  if (record?.["ok"] !== false) return null;
  if (name === "llamactl.residency.cancelOperation") {
    const outcome = record["outcome"];
    const detail = record["detail"];
    if (typeof outcome !== "string" || typeof detail !== "string") return null;
    return {
      code: "cancel_refused",
      message: `residencyCancelOperation ${outcome}: ${detail}`,
    };
  }
  if (name === RESIDENCY_APPLY_PROFILE_TOOL) {
    const reason = asRecord(record["refusal"])?.["reason"] ?? asRecord(record["busy"])?.["reason"];
    if (args["managed"] !== true && reason !== "ConfirmationRequired") {
      return residencyApplyProfileDispatchFailure(record);
    }
    const code = typeof reason === "string" ? reason : "ProfileSwitchFailed";
    return { code, message: `Residency profile switch returned ${code}` };
  }
  if (name !== RESIDENCY_CONTROL_TOOL) return null;
  const reason = record["reason"];
  return typeof reason === "string"
    ? { code: reason, message: `Managed residency control refused (${reason})` }
    : null;
}

/**
 * #284 (DF-11): dispatch failure detector for the residency applyProfile.
 * The procedure writes `ok: false` for refusals (with a `refusal` record)
 * and for failed/cancelled/replayed-failure reports (no `refusal` —
 * the transition executor's `buildReport` writes those with no
 * `refusal`). Dispatch turns both into failed dispatches while keeping the
 * payload in `result`.
 */
function residencyApplyProfileDispatchFailure(record: Record<string, unknown>): {
  code: string;
  message: string;
} {
  const outcome = typeof record["outcome"] === "string" ? record["outcome"] : "unknown";
  const refusal = asRecord(record["refusal"]);
  if (
    refusal !== null &&
    typeof refusal["reason"] === "string" &&
    typeof refusal["detail"] === "string"
  ) {
    return {
      code: "apply_profile_refused",
      message: `residencyApplyProfile ${outcome} (${refusal["reason"]}): ${refusal["detail"]}`,
    };
  }
  const failedStep = recordEntries(record["steps"]).find(
    (step): step is { status: "failed"; action: string; workload: string; detail: string } =>
      step["status"] === "failed" &&
      typeof step["action"] === "string" &&
      typeof step["workload"] === "string" &&
      typeof step["detail"] === "string",
  );
  if (failedStep !== undefined) {
    return {
      code: "apply_profile_failed",
      message: `residencyApplyProfile ${outcome} at ${failedStep.action} ${failedStep.workload}: ${failedStep.detail}`,
    };
  }
  return {
    code: "apply_profile_failed",
    message: `residencyApplyProfile ${outcome}`,
  };
}

async function executeToolCall(
  caller: Caller,
  name: OpsChatToolName,
  args: Record<string, unknown>,
  dryRun: boolean,
): Promise<unknown> {
  if (isDestructiveTool(name)) {
    return await executeMutationDestructiveTool(caller, name, args, dryRun);
  }
  if (isMutationDryRunTool(name)) {
    return await executeMutationDryRunTool(caller, name, args, dryRun);
  }
  return await executeReadTool(caller, name, args);
}

function dispatchErrorEnvelope(err: unknown): { code: string; message: string } {
  const code = err instanceof Error && "code" in err ? String(err.code) : "dispatch_error";
  const message = err instanceof Error ? err.message : String(err);
  return { code, message };
}

/**
 * Dispatch a single tool call. Wrapping the per-tier switches in their
 * own functions keeps router.ts readable and gives tests a pure entry
 * point that doesn't have to speak tRPC's mutation/query envelope.
 */
export async function dispatchOpsChatTool(
  caller: Caller,
  input: OpsChatDispatchInput,
): Promise<OpsChatDispatchResult> {
  const startedAt = Date.now();
  const tier: ToolTier | "unknown" = isKnown(input.name) ? toolTier(input.name) : "unknown";

  try {
    if (!isKnown(input.name)) {
      return {
        ok: false,
        name: input.name,
        tier,
        durationMs: Date.now() - startedAt,
        error: {
          code: "unknown_tool",
          message: `ops-chat dispatch has no handler for '${input.name}'`,
        },
      };
    }

    const result = await executeToolCall(caller, input.name, input.arguments, input.dryRun);

    const refusal =
      residencyToolRefusal(input.name, input.arguments, result) ??
      opsChatStopRefusal(input.name, input.arguments, result) ??
      opsChatResidencyPolicyRefusal(input.name, result);
    if (refusal !== null) {
      return {
        ok: false,
        name: input.name,
        tier,
        durationMs: Date.now() - startedAt,
        result,
        error: refusal,
      };
    }

    return {
      ok: true,
      name: input.name,
      tier,
      durationMs: Date.now() - startedAt,
      result,
    };
  } catch (err) {
    const thrown = isKnown(input.name)
      ? opsChatThrownResidencyPolicyRefusal(input.name, err)
      : null;
    if (thrown !== null) {
      return {
        ok: false,
        name: input.name,
        tier,
        durationMs: Date.now() - startedAt,
        error: thrown,
      };
    }
    return {
      ok: false,
      name: input.name,
      tier,
      durationMs: Date.now() - startedAt,
      error: dispatchErrorEnvelope(err),
    };
  }
}

export function auditOpsChatToolRun(args: {
  tool: string;
  arguments: unknown;
  dryRun: boolean;
  ok: boolean;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
  sessionId?: string;
}): void {
  appendOpsChatAudit({
    ts: new Date().toISOString(),
    tool: args.tool,
    dryRun: args.dryRun,
    argumentsHash: hashArguments(args.arguments),
    ok: args.ok,
    durationMs: args.durationMs,
    ...(args.errorCode !== undefined ? { errorCode: args.errorCode } : {}),
    ...(args.errorMessage !== undefined ? { errorMessage: args.errorMessage } : {}),
    ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {}),
  });
}
