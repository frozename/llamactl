/**
 * Read-only residency profile listing: builds a snapshot of the declared
 * `--to` targets for a single node from its ModelRun and ModelHost
 * manifests.  This module never reads the residency store, never probes
 * processes, and never starts or stops anything — it is purely a
 * manifest-parser that feeds the residency plan/apply-profile flows.
 *
 * The readout reports each workload's residency group exactly as the
 * planner's buildWorkload resolves it (label wins, catalog fallback).
 */
import type { ModelHostManifest } from "../workload/modelhost-schema.js";
import type { ModelRun } from "../workload/schema.js";

import {
  catalogResidencyGroupOf,
  parseResidencyProfiles,
  type ProfileWorkloadSource,
  RESIDENCY_PROFILES_ANNOTATION,
  RESIDENCY_PROTECTED_ANNOTATION,
  residencyGroupLabelOf,
} from "./coordinator.js";

export type ResidencyProfileMember = {
  workload: string;
  kind: "ModelRun" | "ModelHost";
  protected: boolean;
  disabled: boolean;
  group?: string;
};

export type ResidencyProfiles = {
  node: string;
  optedIn: boolean;
  profiles: {
    profile: string;
    workloads: ResidencyProfileMember[];
  }[];
  pinned: {
    workload: string;
    kind: "ModelRun" | "ModelHost";
    group?: string;
  }[];
  duplicateIds: string[];
};

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function nameOf(src: ProfileWorkloadSource): string {
  return src.manifest.metadata.name;
}

// The group buildWorkload assigns: the label wins, else the injected or
// default catalog resolver, whose failure is no group — matching
// coordinator.ts catalogGroupFor so the readout never aborts on the catalog.
// Returned as a spreadable field so a group-less entry omits the key.
function groupFieldOf(
  src: ProfileWorkloadSource,
  catalogGroupOfFn: (src: ProfileWorkloadSource) => string | undefined,
): { group?: string } {
  let group = residencyGroupLabelOf(src.manifest.metadata.labels);
  if (group === undefined) {
    try {
      group = catalogGroupOfFn(src);
    } catch {
      group = undefined;
    }
  }
  return group === undefined ? {} : { group };
}

export function buildResidencyProfiles(input: {
  node: string;
  modelRuns: readonly ModelRun[];
  modelHosts: readonly ModelHostManifest[];
  catalogGroupOf?: (src: ProfileWorkloadSource) => string | undefined;
}): ResidencyProfiles {
  const catalogGroupOfFn = input.catalogGroupOf ?? catalogResidencyGroupOf;

  // Drop off-node and gateway ModelRuns (same filter collectResidencyObservations uses).
  const onNode: ProfileWorkloadSource[] = [
    ...input.modelRuns
      .filter((m) => m.spec.node === input.node && !m.spec.gateway)
      .map((m): ProfileWorkloadSource => ({ kind: "ModelRun", manifest: m })),
    ...input.modelHosts
      .filter((m) => m.spec.node === input.node)
      .map((m): ProfileWorkloadSource => ({ kind: "ModelHost", manifest: m })),
  ];

  // Collect duplicate names across all on-node sources.
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const src of onNode) {
    const n = nameOf(src);
    if (seen.has(n)) duplicates.add(n);
    seen.add(n);
  }
  const duplicateIds = [...duplicates].sort(compareStrings);

  // Build per-workload entries.
  const profileMembers: ResidencyProfileMember[] = [];
  const pinnedEntries: { workload: string; kind: "ModelRun" | "ModelHost"; group?: string }[] = [];
  const profileMap = new Map<string, ResidencyProfileMember[]>();
  let optedIn = false;

  for (const src of onNode) {
    const annotations = src.manifest.metadata.annotations;
    const profiles = parseResidencyProfiles(annotations?.[RESIDENCY_PROFILES_ANNOTATION]);
    const protectedAnnotated = annotations?.[RESIDENCY_PROTECTED_ANNOTATION] === "true";

    const groupField = groupFieldOf(src, catalogGroupOfFn);

    const member: ResidencyProfileMember = {
      workload: nameOf(src),
      kind: src.manifest.kind,
      protected: protectedAnnotated,
      disabled: !src.manifest.spec.enabled,
      ...groupField,
    };

    if (profiles.length === 0) {
      // Unannotated workloads go to pinned (same rule buildWorkload uses).
      pinnedEntries.push({
        workload: nameOf(src),
        kind: src.manifest.kind,
        ...groupField,
      });
    } else {
      optedIn = true;
      for (const profile of profiles) {
        const list = profileMap.get(profile) ?? [];
        list.push(member);
        profileMap.set(profile, list);
      }
    }
  }

  // Sort profiles by name, workloads within each profile by name.
  const profiles = [...profileMap.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([profile, workloads]) => ({
      profile,
      workloads: workloads.sort((a, b) => compareStrings(a.workload, b.workload)),
    }));

  const pinned = pinnedEntries.sort((a, b) => compareStrings(a.workload, b.workload));

  return {
    node: input.node,
    optedIn,
    profiles,
    pinned,
    duplicateIds,
  };
}
