/**
 * #279 DF-06 — pure, synchronous adapter that turns the node's
 * declared workloads (ModelRun + ModelHost manifests) plus observed
 * state into a `ProfileSwitchRequest`, keyed on the opt-in
 * `llamactl.io/residency-profiles` annotation: annotated workloads
 * declare the profiles they serve, unannotated ones are pinned
 * `protected` so a profile switch can never evict them. Group
 * membership is the residency-group label, falling back (#517) to the
 * catalog residencyGroup of the ModelRun's resolved target rel or the
 * ModelHost's first hosted rel, looking up the canonical rel under
 * LLAMA_CPP_MODELS first and the raw spelling as the fallback (#517), the
 * same rule as router.ts directResidencyGroup/catalogTargetGroup (#1164)
 * and the CLI keepAliveGateRel; when every lexical candidate misses, the
 * realpath of the rel under the real models root is tried as a last resort,
 * and a real path that escapes the real root or a dangling symlink stays
 * unmapped. Executing the switch, fencing,
 * suppression and crash recovery live outside this module.
 */
import type {
  PlannerWorkload,
  ProfileSwitchPolicy,
  ProfileSwitchRequest,
} from "@llamactl/core/residency/planner";

import { catalog, env as envMod, target as targetMod } from "@llamactl/core";
import {
  RESIDENCY_GROUPS,
  type ResidencyGroupDeclaration,
} from "@llamactl/core/residency/lifecycle";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { ModelHostManifest } from "../workload/modelhost-schema.js";
import type { ModelRun } from "../workload/schema.js";

import { realpathSync } from "../safe-fs.js";

export const RESIDENCY_PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
export const RESIDENCY_PROTECTED_ANNOTATION = "llamactl.io/residency-protected";

// Deliberate duplicate of server/modelhost.ts:60: importing that module
// here would pull the launch path into a pure module, so the constant
// is re-declared and the contract test pins the two for parity.
export const RESIDENCY_GROUP_LABEL = "llamactl.io/residency-group";

// The single normalizer for the residency-group label: the planner
// (buildWorkload) and the lifecycle decorator's groupOf (apply-profile) both
// read membership through it, so a whitespace-padded label names the same
// group on both sides. A missing or blank label is no group, which hands
// membership to the catalog fallback (#517).
export function residencyGroupLabelOf(
  labels: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const group = labels?.[RESIDENCY_GROUP_LABEL]?.trim();
  return group !== undefined && group.length > 0 ? group : undefined;
}

export type ObservedWorkloadState = "running" | "starting" | "stopped" | "unknown";

export type ProfileWorkloadSource =
  | { kind: "ModelRun"; manifest: ModelRun }
  | { kind: "ModelHost"; manifest: ModelHostManifest };

// Lexical candidates for a profile-switch residency-group fallback (#517),
// mirroring router.ts agentBenchGateRel/directStartGroupRels: the canonical rel
// under LLAMA_CPP_MODELS is looked up first, so the builtin row a raw spelling
// hides wins, then the raw spelling, so a custom row keyed on that form still
// matches. A spelling that lexically escapes the models root stays raw here;
// profileRealRel below is the symlink fallback tried only when every lexical
// candidate misses. This is a deliberate copy of the router.ts pair, kept
// module-private rather than shared through a new export; keep the two in sync
// when either changes.
function profileGroupRels(rel: string): string[] {
  const root = envMod.resolveEnv().LLAMA_CPP_MODELS;
  if (!root) return [rel];
  const canon = relative(resolve(root), resolve(join(root, rel)));
  if (canon !== "" && canon !== ".." && !canon.startsWith(`..${sep}`) && !isAbsolute(canon)) {
    return canon === rel ? [rel] : [canon, rel];
  }
  return [rel];
}

// Symlink fallback for the profile-switch group lookup (#517), the same rule as
// the CLI keepAliveRealRel / benchLaunchRealRel / admitMeasureRealRel: resolve
// the rel against the real
// models root and return the relative spelling inside it. Returns null when
// LLAMA_CPP_MODELS is unset, the file does not exist (a dangling symlink is a
// miss, never an error), or the real path escapes the real root.
function profileRealRel(rel: string): string | null {
  const root = envMod.resolveEnv().LLAMA_CPP_MODELS;
  if (!root) return null;
  try {
    const realRoot = realpathSync(resolve(root));
    const real = realpathSync(resolve(join(root, rel)));
    const out = relative(realRoot, real);
    return out !== "" && out !== ".." && !out.startsWith(`..${sep}`) && !isAbsolute(out)
      ? out
      : null;
  } catch {
    return null;
  }
}

// Catalog membership for a workload whose manifest carries no group label
// (#517): the residencyGroup of a ModelRun's resolved target rel, or of a
// ModelHost's first hosted model, read from the builtin rows plus the custom
// TSV; callers and tests inject catalogGroupOf to resolve it differently. The
// canonical rel under LLAMA_CPP_MODELS is looked up first and the raw spelling
// is the fallback (#517), the same rule as router.ts directResidencyGroup
// (#1164)/catalogTargetGroup and the CLI keepAliveGateRel, so a `./`, `//` or
// interior `..` spelling that stays inside the root still inherits its group;
// a spelling that escapes the models root stays raw. The first candidate with
// a row decides the result, and that row's residencyGroup may be undefined.
// When every lexical candidate misses, the realpath fallback (#517) resolves
// symlinks under the real models root and looks up that spelling; a real path
// escaping the real root or a dangling symlink stays unmapped. Any lookup
// failure is no group, the same
// contract as router.ts catalogTargetGroup (#843), directResidencyGroup (#990)
// and the #1009 apply-profile groupOf, so planning never aborts on the catalog
// and the planner agrees with the executor on membership.
export function catalogResidencyGroupOf(src: ProfileWorkloadSource): string | undefined {
  try {
    const rel =
      src.kind === "ModelHost"
        ? src.manifest.spec.hostedModels[0]?.rel
        : (targetMod.resolveTarget(src.manifest.spec.target.value) ?? undefined);
    if (rel === undefined) return undefined;
    const lexical = profileGroupRels(rel);
    for (const candidate of lexical) {
      const entry = catalog.findByRel(candidate);
      if (entry !== null) return entry.residencyGroup;
    }
    const real = profileRealRel(rel);
    if (real !== null && !lexical.includes(real)) {
      return catalog.findByRel(real)?.residencyGroup;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export type BuildProfileSwitchRequestInput = {
  node: string;
  to: string;
  from?: string | null;
  nowMs: number;
  budgetGiB: number | null;
  modelRuns: readonly ModelRun[];
  modelHosts: readonly ModelHostManifest[];
  observed: ReadonlyMap<string, ObservedWorkloadState>;
  // Memory is keyed by workload name alone: the id is the only stable
  // handle shared across ModelRun and ModelHost sources.
  memoryGiBOf: (name: string) => number;
  // Residency-group resolver for unlabelled workloads (#517); defaults to
  // catalogResidencyGroupOf, tests inject their own.
  catalogGroupOf?: (src: ProfileWorkloadSource) => string | undefined;
  groups?: readonly ResidencyGroupDeclaration[];
  policy?: ProfileSwitchPolicy;
  requiredServices?: string[];
  lastSwitchAtMs?: number | null;
};

export type BuildProfileSwitchRequestResult =
  | { ok: true; request: ProfileSwitchRequest }
  | {
      ok: false;
      reason: "UnknownState" | "NotOptedIn" | "DuplicateId";
      workloads: string[];
    };

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function parseResidencyProfiles(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return [...seen];
}

function mapState(observed: Exclude<ObservedWorkloadState, "unknown">): PlannerWorkload["state"] {
  switch (observed) {
    case "running":
      return "ready";
    case "starting":
      return "loading";
    case "stopped":
      return "downloaded";
  }
}

function nameOf(src: ProfileWorkloadSource): string {
  return src.manifest.metadata.name;
}

function catalogGroupFor(
  src: ProfileWorkloadSource,
  input: BuildProfileSwitchRequestInput,
): string | undefined {
  try {
    return (input.catalogGroupOf ?? catalogResidencyGroupOf)(src);
  } catch {
    return undefined;
  }
}

function buildWorkload(
  src: ProfileWorkloadSource,
  state: Exclude<ObservedWorkloadState, "unknown">,
  input: BuildProfileSwitchRequestInput,
): PlannerWorkload {
  const annotations = src.manifest.metadata.annotations;
  const profiles = parseResidencyProfiles(annotations?.[RESIDENCY_PROFILES_ANNOTATION]);
  // The label always wins, even one naming an undeclared group: the planner
  // still refuses that as InvalidRequest, unchanged by the #517 fallback.
  const group = residencyGroupLabelOf(src.manifest.metadata.labels) ?? catalogGroupFor(src, input);
  const protectedAnnotated = annotations?.[RESIDENCY_PROTECTED_ANNOTATION] === "true";
  const protectedWorkload = profiles.length === 0 ? true : protectedAnnotated;
  return {
    id: nameOf(src),
    profiles,
    state: mapState(state),
    expectedMemoryGiB: input.memoryGiBOf(nameOf(src)),
    ...(group === undefined ? {} : { group }),
    ...(protectedWorkload ? { protected: true } : {}),
    ...(src.manifest.spec.enabled ? {} : { disabled: true }),
  };
}

function duplicateNames(sources: readonly ProfileWorkloadSource[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const src of sources) {
    const name = nameOf(src);
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates].sort(compareStrings);
}

export function buildProfileSwitchRequest(
  input: BuildProfileSwitchRequestInput,
): BuildProfileSwitchRequestResult {
  const sources: ProfileWorkloadSource[] = [
    ...input.modelRuns.map((manifest): ProfileWorkloadSource => ({ kind: "ModelRun", manifest })),
    ...input.modelHosts.map((manifest): ProfileWorkloadSource => ({ kind: "ModelHost", manifest })),
  ];

  const onNode = sources.filter((src) => src.manifest.spec.node === input.node);

  const duplicates = duplicateNames(onNode);
  if (duplicates.length > 0) {
    return { ok: false, reason: "DuplicateId", workloads: duplicates };
  }

  const annotated = onNode.some(
    (src) =>
      parseResidencyProfiles(src.manifest.metadata.annotations?.[RESIDENCY_PROFILES_ANNOTATION])
        .length > 0,
  );
  if (!annotated) {
    return { ok: false, reason: "NotOptedIn", workloads: [] };
  }

  const resolved = onNode.map((src) => ({
    src,
    state: input.observed.get(nameOf(src)) ?? "unknown",
  }));

  const unknown = resolved
    .filter((entry) => entry.state === "unknown")
    .map((entry) => nameOf(entry.src))
    .sort(compareStrings);
  if (unknown.length > 0) {
    return { ok: false, reason: "UnknownState", workloads: unknown };
  }

  const workloads = resolved
    .filter(
      (
        entry,
      ): entry is {
        src: ProfileWorkloadSource;
        state: Exclude<ObservedWorkloadState, "unknown">;
      } => entry.state !== "unknown",
    )
    .map((entry) => buildWorkload(entry.src, entry.state, input))
    .sort((a, b) => compareStrings(a.id, b.id));

  const request: ProfileSwitchRequest = {
    node: input.node,
    to: input.to,
    from: input.from ?? null,
    budgetGiB: input.budgetGiB,
    groups: input.groups ?? RESIDENCY_GROUPS,
    workloads,
    nowMs: input.nowMs,
    ...(input.policy !== undefined ? { policy: input.policy } : {}),
    ...(input.requiredServices !== undefined
      ? { requiredServices: [...input.requiredServices] }
      : {}),
    ...(input.lastSwitchAtMs !== undefined ? { lastSwitchAtMs: input.lastSwitchAtMs } : {}),
  };

  return { ok: true, request };
}
