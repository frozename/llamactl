// #410 P5a, workloads tab scoping: rows for the current tab, per-node
// counts for the rest, and deep-link classification (here / elsewhere /
// missing) without making a network call. The open-drawer selection is
// pure so a route change (popstate from /workloads/a to /workloads/b)
// can be pinned without a mounted component.

import type { AppRouter } from "@llamactl/remote";
import type { inferRouterOutputs } from "@trpc/server";

import type { StatusDotTone } from "@/ui";

import { consoleHref } from "./router";

export interface ConsoleWorkloadRow {
  name: string;
  kind: "ModelRun" | "ModelHost";
  node: string;
  endpoint: string | null;
  workerNodes: string[];
  [k: string]: unknown;
}

export function workloadsForTab<R extends ConsoleWorkloadRow>(
  rows: readonly R[],
  tabNode: string,
): { rows: R[]; others: { node: string; count: number; href: string }[] } {
  const tabRows: R[] = [];
  const otherCounts = new Map<string, number>();

  for (const row of rows) {
    if (row.node === tabNode) {
      tabRows.push(row);
    } else {
      otherCounts.set(row.node, (otherCounts.get(row.node) ?? 0) + 1);
    }
  }

  const others = [...otherCounts.entries()]
    .map(([node, count]) => ({
      node,
      count,
      href: consoleHref({ view: "workloads", node }),
    }))
    .sort((a, b) => a.node.localeCompare(b.node));

  return { rows: tabRows, others };
}

export type WorkloadLocationResult<R extends ConsoleWorkloadRow> =
  | { kind: "here"; row: R }
  | { kind: "elsewhere"; node: string; message: string; href: string }
  | { kind: "missing" };

export function workloadLocation<R extends ConsoleWorkloadRow>(
  rows: readonly R[],
  name: string,
  tabNode: string,
): WorkloadLocationResult<R> {
  // Prefer a row on tabNode with that name.
  const onTab = rows.find((row) => row.node === tabNode && row.name === name);
  if (onTab !== undefined) {
    return { kind: "here", row: onTab };
  }

  // Otherwise find the first row with that name elsewhere.
  const elsewhere = rows.find((row) => row.name === name && row.node !== tabNode);
  if (elsewhere !== undefined) {
    return {
      kind: "elsewhere",
      node: elsewhere.node,
      message: `This workload runs on ${elsewhere.node}. Switch this tab or open a new one`,
      href: consoleHref({ view: "workloads", workload: name, node: elsewhere.node }),
    };
  }

  return { kind: "missing" };
}

export function openWorkloadName(
  rows: readonly ConsoleWorkloadRow[],
  workload: string | undefined,
  tabNode: string,
): string | null {
  if (workload === undefined) return null;
  const location = workloadLocation(rows, workload, tabNode);
  return location.kind === "here" ? location.row.name : null;
}

// Card keys must change exactly when a deep-link move toggles a card's
// route membership: remounting on key change is what makes the drawer
// follow /workloads/a → /workloads/b without a state-syncing effect.
export function workloadCardKey(name: string, routeOpen: string | null): string {
  return `${name}#${routeOpen === name ? "open" : "shut"}`;
}

export function phaseTone(phase: string): StatusDotTone {
  if (phase === "Running") return "ok";
  if (phase === "Mismatch") return "warn";
  if (phase === "Unreachable" || phase === "Foreign") return "err";
  return "idle";
}

type ResidencyStatus = inferRouterOutputs<AppRouter>["residencyStatus"];
export type WorkloadResidencyStatus = Pick<ResidencyStatus, "node" | "lifecycle" | "omlxNative"> &
  Partial<Pick<ResidencyStatus, "leases" | "managed" | "store">>;

export function residencyForNode(
  status: WorkloadResidencyStatus | null | undefined,
  node: string,
): WorkloadResidencyStatus | undefined {
  return status?.node === node ? status : undefined;
}

const residencyLabel = {
  unavailable: "Unavailable",
  downloaded: "Cold",
  loading: "Loading",
  warming: "Loading",
  ready: "Ready",
  draining: "Draining",
  unloading: "Draining",
  failed: "Failed",
};

function formatAgeMs(ms: number): string {
  if (ms < 1000) return `${String(ms)}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m ${String(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return `${String(hours)}h ${String(minutes % 60)}m`;
}

export function residencyOperationProgress(
  operation: { createdAtMs?: number | undefined; updatedAtMs?: number | undefined },
  nowMs: number,
): string {
  const parts: string[] = [];
  if (typeof operation.createdAtMs === "number" && Number.isFinite(operation.createdAtMs)) {
    parts.push(`started ${formatAgeMs(Math.max(0, nowMs - operation.createdAtMs))} ago`);
  }
  if (typeof operation.updatedAtMs === "number" && Number.isFinite(operation.updatedAtMs)) {
    parts.push(`last progress ${formatAgeMs(Math.max(0, nowMs - operation.updatedAtMs))} ago`);
  }
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

// Part of #284: the full one-line rendering of a nonterminal residency
// operation — phase, id, model, target state, reservation and the age
// suffix — so the console matches the CLI/MCP wording without wire types.
// Blank model/target segments and non-finite or negative reservations are
// omitted rather than rendered as noise.
export interface ResidencyOperationRow {
  operationId: string;
  phase: string;
  model?: string | undefined;
  targetState?: string | undefined;
  reservationGiB?: number | undefined;
  createdAtMs?: number | undefined;
  updatedAtMs?: number | undefined;
}

export function residencyOperationLine(operation: ResidencyOperationRow, nowMs: number): string {
  const segments = [
    operation.phase === "committed" ? "In progress" : "Pending",
    operation.operationId,
  ];
  const model = operation.model;
  if (typeof model === "string" && model.trim() !== "") {
    const targetState = operation.targetState;
    segments.push(
      typeof targetState === "string" && targetState.trim() !== ""
        ? `${model} -> ${targetState}`
        : model,
    );
  }
  const reservationGiB = operation.reservationGiB;
  if (
    typeof reservationGiB === "number" &&
    Number.isFinite(reservationGiB) &&
    reservationGiB >= 0
  ) {
    segments.push(`reserves ${reservationGiB.toFixed(1)} GiB`);
  }
  return `${segments.join(" · ")}${residencyOperationProgress(operation, nowMs)}`;
}

// Part of #284: the console notice for an unreadable residency store, never
// including the store path (a filesystem detail the console must not leak).
// Null when the store is absent, healthy, or not in the status at all.
export function residencyStoreNotice(
  store: WorkloadResidencyStatus["store"] | undefined,
): string | null {
  if (store?.present === true && "error" in store) {
    return `Residency store unreadable: ${store.error}`;
  }
  return null;
}

// Part of #284: the console explanation when the node cannot provide a
// displayable residency lifecycle. Query errors are deliberately generic so
// socket and filesystem paths never reach the rendered page.
export type ResidencyQueryOutcome =
  | { kind: "pending" }
  | { kind: "error" }
  | { kind: "success"; data: WorkloadResidencyStatus | null | undefined };

export function residencyUnavailableNotice(
  outcome: ResidencyQueryOutcome,
  node: string,
): string | null {
  if (outcome.kind === "pending") return null;
  if (outcome.kind === "error") {
    return "Residency status unavailable: the node did not answer the status request";
  }
  const data = outcome.data;
  if (data === null || data === undefined) {
    return "Residency status unavailable: the node returned no displayable status";
  }
  if (data.node !== node) {
    return "Residency status unavailable: the status answered for another node";
  }
  if (data.lifecycle?.status === "unavailable") {
    return "Residency lifecycle unavailable on this node; workload rows show Unknown";
  }
  return null;
}

// Part of #284: the managed owner's ledger claim for this exact workload,
// shown beside the serving-process lifecycle label so a Running PID is not
// read as resident. Null when there is no managed section, the ledger is
// unavailable (the overview already says so) or there is no claim.
export function workloadManagedClaimOf(
  status: WorkloadResidencyStatus | undefined,
  workload: string,
): string | null {
  const managed = status?.managed;
  if (managed?.ledger !== "available") return null;
  const claim = managed.claims.find((entry) => entry.workload === workload);
  if (claim === undefined) return null;
  return `Managed ${claim.state} · ${claim.allocationGiB.toFixed(1)} GiB`;
}

// Part of #284: the busy read-out — in-flight request leases and queued
// waiters from the serving process's lease registry — so a Ready or Draining
// row with traffic is not read as idle. Null when the lease data is absent or
// unavailable, when the workload has no lease row, or when there is no activity.
export function workloadLeaseActivityOf(
  status: WorkloadResidencyStatus | undefined,
  workload: string,
): string | null {
  if (status?.leases?.status !== "available") return null;
  const row = status.leases.workloads.find((entry) => entry.workload === workload);
  if (row === undefined) return null;
  const countOf = (value: unknown): number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const active = countOf(row.activeLeaseCount);
  const waiting = countOf(row.waiters);
  const segments: string[] = [];
  if (active > 0) {
    segments.push(`${String(active)} active request${active === 1 ? "" : "s"}`);
  }
  if (waiting > 0) {
    segments.push(`${String(waiting)} waiting`);
  }
  return segments.length === 0 ? null : segments.join(" · ");
}

// Part of #284: the console wording for an oMLX host's native/process mode on
// the serving process. An undecided probe (mode "unknown") is shown, not
// hidden, so it never reads like a non-oMLX row. The probe reason is not part
// of the console projection and is not shown. Null when the status has no
// omlxNative row for this exact workload.
export function workloadEngineModeOf(
  status: WorkloadResidencyStatus | undefined,
  workload: string,
): string | null {
  const row = status?.omlxNative?.workloads.find((entry) => entry.workload === workload);
  if (row === undefined) return null;
  switch (row.mode) {
    case "native":
      return "Native mode";
    case "process-fallback":
      return "Whole-process mode";
    case "unknown":
      return "Native/process mode unknown";
  }
}

export function workloadResidencyOf(
  status: WorkloadResidencyStatus | undefined,
  workload: string,
): string {
  const state =
    status?.lifecycle?.status === "available"
      ? status.lifecycle.workloads.find((row) => row.model === workload)?.state
      : undefined;
  const phase =
    status?.leases?.status === "available"
      ? status.leases.workloads.find((row) => row.workload === workload)?.phase
      : undefined;
  if (state === "failed") return "Failed";
  if (phase === "draining") return "Draining";
  if (state === undefined || (state === "ready" && phase === "unloaded")) return "Unknown";
  return residencyLabel[state];
}
