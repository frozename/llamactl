/**
 * Read-only residency profile listing: builds a snapshot of the declared
 * `--to` targets for a single node from its ModelRun and ModelHost
 * manifests.  This module never reads the residency store, never probes
 * processes, and never starts or stops anything — it is purely a
 * manifest-parser that feeds the residency plan/apply-profile flows.
 */
import type { ModelHostManifest } from "../workload/modelhost-schema.js";
import type { ModelRun } from "../workload/schema.js";

import {
  parseResidencyProfiles,
  RESIDENCY_PROFILES_ANNOTATION,
  RESIDENCY_PROTECTED_ANNOTATION,
} from "./coordinator.js";

export type ResidencyProfileMember = {
  workload: string;
  kind: "ModelRun" | "ModelHost";
  protected: boolean;
  disabled: boolean;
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
  }[];
  duplicateIds: string[];
};

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function nameOf(src: { manifest: ModelRun | ModelHostManifest }): string {
  return src.manifest.metadata.name;
}

export function buildResidencyProfiles(input: {
  node: string;
  modelRuns: readonly ModelRun[];
  modelHosts: readonly ModelHostManifest[];
}): ResidencyProfiles {
  // Drop off-node and gateway ModelRuns (same filter collectResidencyObservations uses).
  const onNode = [
    ...input.modelRuns
      .filter((m) => m.spec.node === input.node && !m.spec.gateway)
      .map((m): { manifest: ModelRun } => ({ manifest: m })),
    ...input.modelHosts
      .filter((m) => m.spec.node === input.node)
      .map((m): { manifest: ModelHostManifest } => ({ manifest: m })),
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
  const pinnedEntries: { workload: string; kind: "ModelRun" | "ModelHost" }[] = [];
  const profileMap = new Map<string, ResidencyProfileMember[]>();
  let optedIn = false;

  for (const src of onNode) {
    const annotations = src.manifest.metadata.annotations;
    const profiles = parseResidencyProfiles(annotations?.[RESIDENCY_PROFILES_ANNOTATION]);
    const protectedAnnotated = annotations?.[RESIDENCY_PROTECTED_ANNOTATION] === "true";

    const member: ResidencyProfileMember = {
      workload: nameOf(src),
      kind: src.manifest.kind,
      protected: protectedAnnotated,
      disabled: !src.manifest.spec.enabled,
    };

    if (profiles.length === 0) {
      // Unannotated workloads go to pinned (same rule buildWorkload uses).
      pinnedEntries.push({
        workload: nameOf(src),
        kind: src.manifest.kind,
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
