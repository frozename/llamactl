// Part of #519: advisory NodeRun knob warnings for the Ops Chat composite.apply
// dry-run preview, mirroring the MCP tool's projection. An unreadable NodeRun
// store or a malformed reply yields no warnings, and nothing is refused.
import type { NodeRun } from "../workload/noderun-schema.js";

import { nodeRunKnobScopeWarnings } from "../residency/procedures.js";
import { nodeRunInertKnobWarnings } from "../workload/noderun-schema.js";
import { listNodeRuns } from "../workload/noderun-store.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

// A workload counts as a knob-scope only when it would actually be applied
// against a known node: enabled, not a gateway registration, and not `auto`
// (an auto workload's node is unknown until placement), matching the schema
// defaults as workloadApplyDryRunKnobWarnings does in dispatch.ts.
function countedNodes(result: unknown): Set<string> {
  const manifest = asRecord(asRecord(result)?.["manifest"]);
  const spec = manifest === null ? null : asRecord(manifest["spec"]);
  const workloads = spec === null ? undefined : spec["workloads"];
  if (!Array.isArray(workloads)) return new Set<string>();
  const nodes = new Set<string>();
  for (const entry of workloads) {
    const workload = asRecord(entry);
    if (workload === null) continue;
    const node = workload["node"];
    if (typeof node !== "string" || node === "" || node === "auto") continue;
    if (workload["enabled"] === false || workload["gateway"] === true) continue;
    nodes.add(node);
  }
  return nodes;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortedWarnings(entries: Map<string, string>): string[] {
  return [...entries].sort(([a], [b]) => compareStrings(a, b)).map(([, warning]) => warning);
}

// One NodeRun at a time, deduped by metadata.name, so a NodeRun matched by
// two nodes is listed once — the same shape nodeRunKnobScopeWarnings keeps.
function knobScopeWarnings(
  nodes: ReadonlySet<string>,
  runs: readonly NodeRun[],
): Map<string, string> {
  const byName = new Map<string, string>();
  for (const node of nodes) {
    for (const run of runs) {
      if (byName.has(run.metadata.name)) continue;
      const [warning] = nodeRunKnobScopeWarnings(node, [run]);
      if (warning !== undefined) byName.set(run.metadata.name, warning);
    }
  }
  return byName;
}

function inertKnobWarnings(
  nodes: ReadonlySet<string>,
  runs: readonly NodeRun[],
): Map<string, string> {
  const byName = new Map<string, string>();
  for (const run of runs) {
    if (!nodes.has(run.metadata.name)) continue;
    if (byName.has(run.metadata.name)) continue;
    const [warning] = nodeRunInertKnobWarnings(run);
    if (warning !== undefined) byName.set(run.metadata.name, warning);
  }
  return byName;
}

export function compositeDryRunKnobWarnings(result: unknown): {
  knobScopeWarnings?: string[];
  inertKnobWarnings?: string[];
} {
  const nodes = countedNodes(result);
  if (nodes.size === 0) return {};
  let runs: ReturnType<typeof listNodeRuns>;
  try {
    runs = listNodeRuns();
  } catch {
    return {};
  }
  const scope = knobScopeWarnings(nodes, runs);
  const inert = inertKnobWarnings(nodes, runs);
  return {
    ...(scope.size > 0 ? { knobScopeWarnings: sortedWarnings(scope) } : {}),
    ...(inert.size > 0 ? { inertKnobWarnings: sortedWarnings(inert) } : {}),
  };
}
