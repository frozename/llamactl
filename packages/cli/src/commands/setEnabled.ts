import type { ModelHostManifest } from "@llamactl/remote/workload/modelhost-schema";

import { resolveEnv } from "@llamactl/core/env";
import { hasManagedRuntimeMarker } from "@llamactl/core/residency/managed-runtime";
import { catalogQualificationStages } from "@llamactl/core/workloadRuntime";
import {
  config as kubecfg,
  nodeRunKnobScopeWarnings,
  noderunSchema,
  noderunStore,
  workloadApply,
  type workloadSchema,
  workloadStore,
} from "@llamactl/remote";
import {
  type AdmissionRefusalReason,
  admissionRefusalReason,
  applyOneModelHost,
} from "@llamactl/remote/workload/apply";
import { ModelHostManifestSchema } from "@llamactl/remote/workload/modelhost-schema";
import { loadModelHostByName, saveModelHost } from "@llamactl/remote/workload/modelhost-store";

import {
  getAuthenticatedAgentClientByName,
  getGlobals,
  getNodeClientByName,
} from "../dispatcher.js";
import { nodeRunBudgetLookup, nodeRunResidencyLookup } from "./noderun-helpers.js";

export interface SetEnabledResult {
  code: number;
  message?: string;
  /** #274: set when the apply failed on an admission refusal. */
  reason?: AdmissionRefusalReason;
  /**
   * Part of #519: the advisory knob texts for the manifest's `spec.node`: the
   * `nodeRunKnobScopeMismatch` texts first, then the `nodeRunInertKnobWarnings`
   * text for the NodeRun selected by `metadata.name` equal to `spec.node`. Advisory only — admission, the exit code and the
   * message are untouched. Computed on first read of the key (or an `in` check
   * or key enumeration), so a caller that never reads it (the supervisor
   * executor) costs no NodeRun listing, and absent as a key entirely when
   * there are none.
   */
  warnings?: string[];
  /**
   * Part of #518: set only on a successful local enable whose rel's routing
   * stage (the catalog stage with qualification overrides applied, via
   * `catalogQualificationStages`) is `experimental` or `degraded`. Signal only
   * — routing, admission, persistence and the exit code are untouched. The key
   * is absent otherwise, so a clean result stays byte-exact.
   */
  qualificationStage?: "experimental" | "degraded";
}

// Part of #519: the reasons checkEvictMinResidency / checkEvictSwitchCooldown
// in packages/remote/src/workload/apply.ts stamp when the NodeRun residency
// policy refuses an eviction victim; mirrors the MCP and Ops Chat
// apply_refused mapping.
const ENABLE_RESIDENCY_POLICY_EVICT_REASONS: ReadonlySet<string> = new Set([
  "EvictMinResidency",
  "EvictMinResidencyUnknown",
  "EvictCooldown",
  "EvictCooldownUnknown",
]);

interface ApplyFailure {
  error: string;
  reason?: AdmissionRefusalReason;
  policyReason?: string;
}

// Part of #519: the first 'False' condition carrying one of the residency
// policy evict reasons, of any type: Applied when the server was not
// matching, EvictRefused when it already was — both shapes come from
// evictRefusalResult.
function residencyPolicyEvictReason(result: workloadApply.ApplyResult): string | undefined {
  for (const condition of result.statusSection.conditions) {
    if (condition.status !== "False") continue;
    if (condition.reason === undefined) continue;
    if (ENABLE_RESIDENCY_POLICY_EVICT_REASONS.has(condition.reason)) return condition.reason;
  }
  return undefined;
}

export interface SetEnabledDeps {
  loadWorkloadByName?: typeof workloadStore.loadWorkloadByName | undefined;
  saveWorkload?: typeof workloadStore.saveWorkload | undefined;
  applyOne?: typeof workloadApply.applyOne | undefined;
  loadModelHostByName?: typeof loadModelHostByName | undefined;
  saveModelHost?: typeof saveModelHost | undefined;
  applyOneModelHost?: typeof applyOneModelHost | undefined;
  loadConfig?: typeof kubecfg.loadConfig | undefined;
  resolveNode?: typeof kubecfg.resolveNode | undefined;
  getNodeClientByName?: typeof getNodeClientByName | undefined;
  listNodeRuns?: typeof noderunStore.listNodeRuns | undefined;
  /** Part of #518: test seam for the routing-stage catalog read. */
  catalogQualificationStages?: typeof catalogQualificationStages | undefined;
}

function loadManifest(
  name: string,
  deps: SetEnabledDeps,
): workloadSchema.ModelRun | ModelHostManifest | null {
  const loadWorkload = deps.loadWorkloadByName ?? workloadStore.loadWorkloadByName;
  try {
    return loadWorkload(name);
  } catch {
    try {
      return (deps.loadModelHostByName ?? loadModelHostByName)(name);
    } catch {
      return null;
    }
  }
}

// Part of #519: an enabled ModelRun (not a `spec.gateway` manifest) or an
// enabled ModelHost is the only shape that can carry a mis-scoped or inert
// NodeRun knob pair, and it reports the knob-scope projection over the
// NodeRuns on disk for `spec.node`, followed by the `nodeRunInertKnobWarnings`
// text of the NodeRun selected by `metadata.name` equal to `spec.node` (the
// same selection the admission lookups read). The list is advisory, so it is
// handed over as a thunk that reads nothing until something asks: the budget
// and residency lookups stay the only listings an enable performs. A listing
// failure warns about nothing.
function knobScopeWarnings(
  manifest: workloadSchema.ModelRun | ModelHostManifest,
  enabled: boolean,
  deps: SetEnabledDeps,
): (() => string[]) | undefined {
  if (!enabled || (manifest.kind !== "ModelHost" && manifest.spec.gateway)) return undefined;
  return (): string[] => {
    try {
      const listNodeRuns = deps.listNodeRuns ?? noderunStore.listNodeRuns;
      const nodeRuns = listNodeRuns();
      const selected = nodeRuns.find((run) => run.metadata.name === manifest.spec.node);
      return [
        ...nodeRunKnobScopeWarnings(manifest.spec.node, nodeRuns),
        ...(selected === undefined ? [] : noderunSchema.nodeRunInertKnobWarnings(selected)),
      ];
    } catch {
      return [];
    }
  };
}

async function applyModelRunManifest(
  manifest: workloadSchema.ModelRun,
  deps: SetEnabledDeps,
): Promise<ApplyFailure | null> {
  const applyOne = deps.applyOne ?? workloadApply.applyOne;
  const loadConfig = deps.loadConfig ?? kubecfg.loadConfig;
  const resolveNode = deps.resolveNode ?? kubecfg.resolveNode;
  const getClient = deps.getNodeClientByName ?? getNodeClientByName;
  const save = deps.saveWorkload ?? workloadStore.saveWorkload;
  if (!manifest.spec.enabled) save(manifest);
  const cfg = loadConfig();
  const result = await applyOne(manifest, (n) => getClient(n), undefined, undefined, {
    resolveNodeIdentity: (n) => {
      try {
        return resolveNode(cfg, n).node.endpoint || null;
      } catch {
        return null;
      }
    },
    getNodeBudgetGiB: nodeRunBudgetLookup(deps.listNodeRuns),
    getNodeResidency: nodeRunResidencyLookup(deps.listNodeRuns),
  });
  if (manifest.spec.enabled && !result.error) save(manifest);
  if (!result.error) return null;
  const reason = admissionRefusalReason(result);
  const policyReason = residencyPolicyEvictReason(result);
  return {
    error: result.error,
    ...(reason !== undefined ? { reason } : {}),
    ...(policyReason !== undefined ? { policyReason } : {}),
  };
}

async function applyModelHostManifest(
  manifest: ModelHostManifest,
  deps: SetEnabledDeps,
): Promise<ApplyFailure | null> {
  const getClient = deps.getNodeClientByName ?? getNodeClientByName;
  const save = deps.saveModelHost ?? saveModelHost;
  if (!manifest.spec.enabled) save(manifest);
  // #557: a disabled manifest is exempt from enabled-only schema rules (the
  // libosmos --budget vs memory-charge check), and applyOneModelHost's
  // admission never re-parses the schema. Validate the enabled manifest the
  // way saveModelHost will before anything starts, so an invalid enable is
  // refused with no apply and the on-disk manifest left untouched.
  if (manifest.spec.enabled) {
    const { status: _status, ...desired } = manifest as ModelHostManifest & { status?: unknown };
    const parsed = ModelHostManifestSchema.safeParse(desired);
    if (!parsed.success) {
      return {
        error: `invalid manifest: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
      };
    }
  }
  const outcome = await (deps.applyOneModelHost ?? applyOneModelHost)(
    manifest,
    (n) => getClient(n),
    undefined,
    {
      getNodeBudgetGiB: nodeRunBudgetLookup(deps.listNodeRuns),
      getNodeResidency: nodeRunResidencyLookup(deps.listNodeRuns),
    },
  );
  if (manifest.spec.enabled && outcome.ok) save(manifest);
  if (outcome.ok) return null;
  return {
    error: outcome.error,
    ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
  };
}

// Part of #519: the thunk runs at most once, on the first read of `warnings`,
// an `in` check for it, or a key enumeration (Object.keys, a spread, JSON).
// A non-empty list then becomes a plain own data property; an empty one leaves
// no key at all, so a clean enable result stays byte-exact and any JSON body
// keeps its shape. Until then nothing is listed.
function withWarnings(
  result: SetEnabledResult,
  compute: (() => string[]) | undefined,
): SetEnabledResult {
  if (compute === undefined) return result;
  let pending: (() => string[]) | undefined = compute;
  const materialize = (): void => {
    if (pending === undefined) return;
    const run = pending;
    pending = undefined;
    const warnings = run();
    if (warnings.length > 0) result.warnings = warnings;
  };
  return new Proxy(result, {
    get: (target, key, receiver): unknown => {
      if (key === "warnings") materialize();
      return Reflect.get(target, key, receiver);
    },
    has: (target, key): boolean => {
      if (key === "warnings") materialize();
      return Reflect.has(target, key);
    },
    ownKeys: (target): (string | symbol)[] => {
      materialize();
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor: (target, key): PropertyDescriptor | undefined => {
      if (key === "warnings") materialize();
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
}

// Part of #518: the routing stage of the rel this manifest serves, keyed the
// way get/describe key a workload (#522) — a ModelRun by its target rel, a
// ModelHost by its first hosted model. A catalog read must never change what
// enable did, so any throw reads as "no flag".
function enabledQualificationFlag(
  manifest: workloadSchema.ModelRun | ModelHostManifest,
  deps: SetEnabledDeps,
): {
  qualificationStage?: "experimental" | "degraded";
} {
  try {
    const rel =
      manifest.kind === "ModelRun"
        ? manifest.spec.target.value
        : (manifest.spec.hostedModels[0]?.rel ?? "");
    const readStages = deps.catalogQualificationStages ?? catalogQualificationStages;
    const stage = readStages(resolveEnv()).get(rel);
    return stage === "experimental" || stage === "degraded" ? { qualificationStage: stage } : {};
  } catch {
    return {};
  }
}

function failureResult(verb: string, failure: ApplyFailure): SetEnabledResult {
  if (failure.reason === undefined) {
    // Part of #519: a residency policy refusal names its reason; no typed
    // AdmissionRefusalReason rides along, so `reason` stays unset.
    if (failure.policyReason !== undefined) {
      return {
        code: 1,
        message: `${verb}: ${failure.error}\n${verb}: residency policy refused: ${failure.policyReason}\n`,
      };
    }
    return { code: 1, message: `${verb}: ${failure.error}\n` };
  }
  return {
    code: 1,
    message: `${verb}: ${failure.error}\n${verb}: admission refused: ${failure.reason}\n`,
    reason: failure.reason,
  };
}

export async function setWorkloadEnabledWithDeps(
  name: string,
  enabled: boolean,
  deps: SetEnabledDeps = {},
): Promise<SetEnabledResult> {
  const manifest = loadManifest(name, deps);
  if (!manifest) {
    return {
      code: 1,
      message: `${enabled ? "enable" : "disable"}: workload not found: ${name}\n`,
    };
  }

  manifest.spec.enabled = enabled;

  const warnings = knobScopeWarnings(manifest, enabled, deps);
  const verb = enabled ? "enable" : "disable";

  const failure =
    manifest.kind === "ModelRun"
      ? await applyModelRunManifest(manifest, deps)
      : await applyModelHostManifest(manifest, deps);

  if (failure) return withWarnings(failureResult(verb, failure), warnings);

  // Part of #518: spread in before withWarnings, so an unflagged enable keeps
  // the same keys it always had. The message text is untouched because
  // supervisor.ts prints `r.message`.
  const flag = enabled ? enabledQualificationFlag(manifest, deps) : {};
  return withWarnings(
    {
      code: 0,
      message: `${enabled ? "enabled" : "disabled"} ${manifest.kind.toLowerCase()}/${name}\n`,
      ...flag,
    },
    warnings,
  );
}

export async function setManagedWorkloadEnabled(
  name: string,
  enabled: boolean,
  ownerClient: typeof getAuthenticatedAgentClientByName = getAuthenticatedAgentClientByName,
): Promise<SetEnabledResult> {
  const verb = enabled ? "enable" : "disable";
  const globals = getGlobals();
  const node = globals.nodeName;
  if (!node || node === "local" || node === "all") {
    return { code: 1, message: `${verb}: --managed requires --node <owner>\n` };
  }
  try {
    const result = await ownerClient(node, globals).managedWorkloadSetEnabled.mutate({
      workload: name,
      enabled,
    });
    return { code: 0, message: `${result.action} ${result.name} on ${node}\n` };
  } catch (error) {
    return {
      code: 1,
      message: `${verb}: ${error instanceof Error ? error.message : String(error)}\n`,
    };
  }
}

export async function setWorkloadEnabled(
  name: string,
  enabled: boolean,
): Promise<SetEnabledResult> {
  if (hasManagedRuntimeMarker(resolveEnv().LOCAL_AI_RUNTIME_DIR)) {
    return { code: 1, message: "use --managed --node <owner> to change this managed workload\n" };
  }
  return await setWorkloadEnabledWithDeps(name, enabled);
}
