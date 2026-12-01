import type { BigIntStats } from "node:fs";

import { openaiProxy, routingCatalog, server, workloadRuntime } from "@llamactl/core";
import {
  modelhostStartAttemptFile,
  modelhostStartingFile,
  readModelHostState,
} from "@llamactl/core/engines/state";
import { resolveEnv } from "@llamactl/core/env";
import { type PidRecordQuery, verifyPidFiles } from "@llamactl/core/pidIdentity";
import { managedRuntimeMarker } from "@llamactl/core/residency/managed-runtime";
import { dirname, isAbsolute, join } from "node:path";
import { parse as parseYaml } from "yaml";

import type { StartAgentOptions } from "./serve.js";

import { defaultResidencyStorePath } from "../residency/store.js";
import { managedAdmissionStorePath } from "../residency/target-admission-policy.js";
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "../safe-fs.js";
import { parseModelHost } from "../workload/modelhost-store.js";
import { parseNodeRun } from "../workload/noderun-store.js";
import { defaultWorkloadsDir, parseWorkload } from "../workload/store.js";
import { coldLaunchReceiptPath } from "./managed-cold-launch-receipts.js";

type InventoryReader = () => routingCatalog.UnmanagedPeerInventory | undefined;
type Resolved = ReturnType<typeof resolveEnv>;

function identity(path: string, disallowedMode = 0o022n): string {
  const stat = lstatSync(path, { bigint: true });
  const uid = process.getuid?.();
  const owned = stat.uid === 0n || (uid !== undefined && stat.uid === BigInt(uid));
  if (!stat.isDirectory() || !owned || (stat.mode & disallowedMode) !== 0n) {
    throw new Error("Peer inventory directory is untrusted");
  }
  accessSync(path, constants.R_OK | constants.X_OK);
  return `${realpathSync(path)}:${String(stat.dev)}:${String(stat.ino)}`;
}

function inspect(path: string): BigIntStats | undefined {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function generation(stat: NonNullable<ReturnType<typeof inspect>>): string {
  return [stat.dev, stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs, stat.size].join(":");
}

function watchPaths(): {
  record: (path: string, kind: "file" | "directory" | "absent") => boolean;
  unchanged: () => boolean;
} {
  const stamps = new Map<string, string | undefined>();
  return {
    record(path, kind): boolean {
      const stat = inspect(path);
      if (
        stat !== undefined &&
        ((stat.mode & 0o022n) !== 0n ||
          !(kind === "file" ? stat.isFile() : kind === "directory" && stat.isDirectory()))
      ) {
        throw new Error("Peer inventory path is untrusted");
      }
      stamps.set(path, stat === undefined ? undefined : generation(stat));
      return stat !== undefined;
    },
    unchanged: () =>
      [...stamps].every(([path, stamp]) => {
        const stat = inspect(path);
        return (stat === undefined ? undefined : generation(stat)) === stamp;
      }),
  };
}

type WatchPaths = ReturnType<typeof watchPaths>["record"];

// An absent journal may live under a directory that has never been created.
function existingJournalParent(path: string): string {
  let dir = dirname(path);
  while (inspect(dir) === undefined) dir = dirname(dir);
  return dir;
}

// DEV_STORAGE can be a symlink to the agent user's mounted volume.
function journalParentIdentity(path: string): string {
  return identity(realpathSync(path), 0o002n);
}

function watchStoreAbsence(path: string, watch: WatchPaths): void {
  for (const suffix of ["", "-shm", "-wal", "-journal"]) watch(path + suffix, "absent");
}

function verifyManifest(raw: string): void {
  const document = parseYaml(raw) as { kind?: unknown } | null;
  switch (document?.kind) {
    case "NodeRun":
      parseNodeRun(raw);
      return;
    case "ModelHost":
      if (parseModelHost(raw).spec.omlxNativeResidency !== undefined)
        throw new Error("Peer desired file requires a managed owner");
      return;
    default:
      parseWorkload(raw);
  }
}

function verifyDesired(dir: string, watch: WatchPaths): void {
  if (!watch(dir, "directory")) throw new Error("Peer desired directory is missing");
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".yaml")) continue;
    const path = join(dir, name);
    if (!watch(path, "file")) throw new Error("Peer desired file disappeared");
    verifyManifest(readFileSync(path, "utf8"));
  }
}

function watchRunningRecord(base: string, watch: WatchPaths): PidRecordQuery | undefined {
  const recordPath = base + ".pid";
  const hasPid = watch(recordPath, "file");
  const hasState = watch(base + ".state", "file");
  if (!hasPid && !hasState) return undefined;
  if (!hasPid || !hasState) throw new Error("Peer route publication is incomplete");
  const raw = readFileSync(recordPath, "utf8").trim();
  const pid = Number(raw);
  if (!/^[1-9][0-9]*$/u.test(raw) || !Number.isSafeInteger(pid))
    throw new Error("Peer route PID is invalid");
  return { recordPath, pid };
}

type RunningRecord = { name: string; kind: "ModelRun" | "ModelHost"; record: PidRecordQuery };

function runtimeRecords(resolved: Resolved, watch: WatchPaths): RunningRecord[] {
  const root = workloadRuntime.workloadRuntimeRoot(resolved);
  if (!watch(root, "directory")) return [];
  const records: RunningRecord[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Peer route directory is untrusted");
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    if (!watch(dir, "directory")) throw new Error("Peer route directory disappeared");
    watch(coldLaunchReceiptPath(resolved, entry.name), "absent");
    const key = { name: entry.name };
    watch(modelhostStartingFile(resolved, key), "absent");
    watch(modelhostStartAttemptFile(resolved, key), "absent");
    const run = watchRunningRecord(join(dir, "llama-server"), watch);
    const host = watchRunningRecord(join(dir, "modelhost"), watch);
    if (run !== undefined) records.push({ name: entry.name, kind: "ModelRun", record: run });
    if (host !== undefined) records.push({ name: entry.name, kind: "ModelHost", record: host });
  }
  return records;
}

function aliasesForRunningRecord(resolved: Resolved, info: RunningRecord): string[] {
  const { name, kind, record } = info;
  if (kind === "ModelHost") {
    const state = readModelHostState({ name }, resolved);
    if (state?.pid !== record.pid || state.requiresOwnerTransport === true)
      throw new Error("Peer ModelHost route is unverified");
    return state.modelAliases;
  }
  const state = server.readServerState({ name }, resolved);
  if (state?.pid !== record.pid || state.publicationPending !== undefined || !state.rel)
    throw new Error("Peer ModelRun route is unverified");
  return workloadRuntime.modelRunRouteAliases(state);
}

function collectRouteAliases(resolved: Resolved, records: RunningRecord[]): string[] {
  const verdicts = verifyPidFiles(records.map(({ record }) => record));
  const aliases = openaiProxy.defaultTargetModelIds(resolved);
  for (const info of records) {
    const verdict = verdicts.get(info.record.recordPath);
    if (verdict === "dead" || verdict === "reused") continue;
    if (verdict !== "alive") throw new Error("Peer route PID is unverified");
    for (const alias of aliasesForRunningRecord(resolved, info)) aliases.add(alias);
  }
  return [...aliases].sort();
}

export function prepareUnmanagedPeerInventory(
  opts: StartAgentOptions,
): InventoryReader | undefined {
  const { nodeName } = opts;
  if (
    opts.unmanagedPeerInventory !== true ||
    opts.noAuth === true ||
    opts.tls === undefined ||
    nodeName === undefined ||
    opts.managedLaunchAdmission !== undefined ||
    opts.managedColdOwnerFactory !== undefined ||
    opts.managedColdModelRuns !== undefined ||
    opts.managedPeerColdCredentials !== undefined ||
    opts.managedPeerColdGateway !== undefined ||
    opts.managedInferenceHolds !== undefined ||
    opts.executionAdmission !== undefined ||
    opts.managedOwnerActivity !== undefined ||
    opts.peerDeclarationProvenance !== undefined
  ) {
    return undefined;
  }
  try {
    const runtime = resolveEnv().LOCAL_AI_RUNTIME_DIR;
    const desired = defaultWorkloadsDir();
    const operations = defaultResidencyStorePath();
    if (![runtime, desired, operations].every(isAbsolute)) return undefined;
    const runtimeIdentity = identity(runtime);
    const desiredIdentity = identity(desired);
    const operationsParent = existingJournalParent(operations);
    const operationsIdentity = journalParentIdentity(operationsParent);
    const current = (resolved: Resolved): boolean =>
      (process.env["LLAMACTL_NODE_NAME"] ?? nodeName) === nodeName &&
      resolved.LOCAL_AI_RUNTIME_DIR === runtime &&
      defaultWorkloadsDir() === desired &&
      defaultResidencyStorePath() === operations &&
      identity(runtime) === runtimeIdentity &&
      identity(desired) === desiredIdentity &&
      existingJournalParent(operations) === operationsParent &&
      journalParentIdentity(operationsParent) === operationsIdentity;
    return (): routingCatalog.UnmanagedPeerInventory | undefined => {
      try {
        const resolved = resolveEnv();
        if (!current(resolved)) return undefined;
        const { record, unchanged } = watchPaths();
        record(managedRuntimeMarker(runtime), "absent");
        record(join(runtime, "llama-server.pid"), "absent");
        record(join(runtime, "llama-server.state"), "absent");
        watchStoreAbsence(managedAdmissionStorePath(runtime), record);
        watchStoreAbsence(operations, record);
        verifyDesired(desired, record);
        const aliases = collectRouteAliases(resolved, runtimeRecords(resolved, record));
        const latest = resolveEnv();
        return unchanged() &&
          current(latest) &&
          resolved.LLAMA_CPP_DEFAULT_MODEL === latest.LLAMA_CPP_DEFAULT_MODEL &&
          resolved.LLAMA_CPP_SERVER_ALIAS === latest.LLAMA_CPP_SERVER_ALIAS
          ? routingCatalog.readUnmanagedPeerInventory(
              { schemaVersion: 1, nodeId: nodeName, routeAliases: aliases },
              nodeName,
            )
          : undefined;
      } catch {
        return undefined;
      }
    };
  } catch {
    return undefined;
  }
}
