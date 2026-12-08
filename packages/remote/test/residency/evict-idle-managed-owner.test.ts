// Part of #284 (DF-11): the owner-scoped idle-eviction preview resolves the
// authenticated managed owner (including aliases) instead of consulting
// LLAMACTL_NODE_NAME. The targeted wet path stays serving-process scoped.
// RED at the pinned base: residencyEvictIdle ignores ctx.managedLaunchAdmission.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import {
  createResidencyLeases,
  type ResidencyLeases,
  setResidencyLeaseRegistry,
} from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ManagedLaunchAdmission } from "../../src/residency/managed-launch-admission.js";
import type { IdleEvictResult, IdleEvictRow } from "../../src/residency/procedures.js";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import {
  defaultResidencyStorePath,
  openResidencyOperationStore,
  type ResidencyLifecycleStore,
  type ResidencyOperationStore,
  type ResidencyStateRecord,
} from "../../src/residency/store.js";
import { router } from "../../src/router.js";
import { mkdirSync, mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { saveNodeRun } from "../../src/workload/noderun-store.js";
import { ModelRunSchema } from "../../src/workload/schema.js";
import { loadWorkloadByName, saveWorkload } from "../../src/workload/store.js";

const NODE = "gpu1";
const ALIAS = "gpu1-alias";
const FOREIGN_NODE = "gpu2";
const NOW = 1_000_000_000;
const IDLE_EVICTED_AT = "llamactl.io/idle-evicted-at";
const ENV_KEYS = [
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_WORKLOADS_DIR",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
  "LLAMACTL_CONFIG",
  "LLAMACTL_OPS_CHAT_AUDIT",
  "LLAMACTL_UNIFIED_PROXY",
  "LLAMACTL_NODE_NAME",
] as const;

type Store = ResidencyOperationStore & ResidencyLifecycleStore;
type Fence = { ownerId: string; incarnation: string; fenceToken: number };
type SeedRow = { model: string; target: ResidencyState; group?: string };

let root = "";
let workloadsDir = "";
let leases: ResidencyLeases;
let savedEnv: Record<string, string | undefined> = {};

const storePath = (): string => defaultResidencyStorePath();

function seedPathTo(target: ResidencyState): ResidencyState[] {
  switch (target) {
    case "downloaded":
      return ["downloaded"];
    case "loading":
      return ["downloaded", "loading"];
    case "ready":
      return ["downloaded", "loading", "warming", "ready"];
    case "unavailable":
    case "warming":
    case "draining":
    case "unloading":
    case "failed":
      throw new Error(`no seed path to residency state ${target}`);
  }
}

function seed(rows: readonly SeedRow[]): void {
  const store = openResidencyOperationStore({ path: storePath() });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const row of rows) {
      for (const to of seedPathTo(row.target)) {
        const result = store.transitionResidencyState({
          fenceToken: fence.fenceToken,
          model: row.model,
          ...(to === "loading" && row.group !== undefined ? { group: row.group } : {}),
          to,
          expectedVersion: store.getResidencyState(row.model)?.version ?? 0,
          nowMs: NOW,
        });
        expect(result.ok).toBe(true);
      }
    }
  } finally {
    store.close();
  }
}

function readState(model: string): ResidencyStateRecord | null {
  const store = openResidencyOperationStore({ path: storePath() });
  try {
    return store.getResidencyState(model);
  } finally {
    store.close();
  }
}

function writeNodeRun(name: string, residency?: { idleEvictSeconds: number }): void {
  saveNodeRun(
    {
      apiVersion: "llamactl/v1",
      kind: "NodeRun",
      metadata: { name, labels: {} },
      spec: {
        node: name,
        ...(residency === undefined ? {} : { residency }),
        infra: [],
      },
    },
    workloadsDir,
  );
}

function writeRun(name: string): void {
  saveWorkload(
    ModelRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name, labels: {} },
      spec: {
        node: NODE,
        enabled: true,
        restartPolicy: "Always",
        target: { kind: "rel", value: `${name}/missing.gguf` },
      },
    }),
    workloadsDir,
  );
}

function ownerFixture(): { owned: ReturnType<typeof router.createCaller> } {
  const managedLaunchAdmission: ManagedLaunchAdmission = {
    run: () => Promise.resolve({ ran: false, detail: "read-only" }),
    ownsNode: (node) => node === NODE || node === ALIAS,
    ownerNodeId: NODE,
    readStatus: () => ({
      ownerNodeId: NODE,
      ledger: "available",
      profile: { kind: "selected", profile: "chat" },
      budgetGiB: 24,
      claims: [],
    }),
  };
  return { owned: router.createCaller({ managedLaunchAdmission }) };
}

function rowFor(result: IdleEvictResult, workload: string): IdleEvictRow | undefined {
  return result.ok ? result.rows.find((row) => row.workload === workload) : undefined;
}

function idleEvictedAt(): string | undefined {
  return loadWorkloadByName("w1", workloadsDir).metadata.annotations[IDLE_EVICTED_AT];
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  root = mkdtempSync(join(tmpdir(), "llamactl-evict-idle-owner-"));
  workloadsDir = join(root, "workloads");
  mkdirSync(workloadsDir, { recursive: true });
  mkdirSync(join(root, "models"), { recursive: true });
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(root, "residency", "operations.sqlite"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_OPS_CHAT_AUDIT: join(root, "ops-chat.jsonl"),
    LLAMACTL_UNIFIED_PROXY: "0",
  });
  Reflect.deleteProperty(process.env, "LLAMACTL_NODE_NAME");
  setSessionRefcountRegistry(null);
  leases = createResidencyLeases({ now: () => NOW });
  setResidencyLeaseRegistry(leases);
  writeNodeRun(NODE, { idleEvictSeconds: 60 });
  // The foreign node needs the same knob so G2 exercises serving-node scope
  // rather than the earlier Disabled gate.
  writeNodeRun(FOREIGN_NODE, { idleEvictSeconds: 60 });
  writeRun("w1");
  seed([{ model: "w1", target: "ready" }]);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
  workloadsDir = "";
  savedEnv = {};
});

describe("residencyEvictIdle managed owner scope", () => {
  test("M1: the owner's dry run resolves the owned serving node", async () => {
    const { owned } = ownerFixture();

    const result = await owned.residencyEvictIdle({ node: NODE });

    expect(result).toMatchObject({ ok: true, dryRun: true, windowSeconds: 60 });
    expect(rowFor(result, "w1")).toMatchObject({ action: "would-evict", kind: "modelrun" });
    expect(readState("w1")?.state).toBe("ready");
    expect(leases.snapshot("w1").phase).toBe("open");
    expect(idleEvictedAt()).toBeUndefined();
  });

  test("M2: an authenticated alias uses the owner's NodeRun window", async () => {
    const { owned } = ownerFixture();

    const result = await owned.residencyEvictIdle({ node: ALIAS });

    expect(result).toMatchObject({ ok: true, dryRun: true, windowSeconds: 60 });
    expect(rowFor(result, "w1")).toMatchObject({ action: "would-evict", kind: "modelrun" });
  });

  test("M3: the owner scope ignores LLAMACTL_NODE_NAME while anonymous stays env-scoped", async () => {
    process.env["LLAMACTL_NODE_NAME"] = "other";
    const { owned } = ownerFixture();

    const ownedResult = await owned.residencyEvictIdle({ node: NODE });
    const anonymousResult = await router.createCaller({}).residencyEvictIdle({ node: NODE });

    expect(ownedResult).toMatchObject({ ok: true, dryRun: true, windowSeconds: 60 });
    expect(anonymousResult).toMatchObject({ ok: false, reason: "NotServingNode" });
  });

  test("M4: the preview window matches the owner-scoped status window", async () => {
    const { owned } = ownerFixture();

    const idleEviction = (await owned.residencyStatus({ node: NODE })).idleEviction;
    expect(idleEviction).toMatchObject({ status: "available", idleEvictSeconds: 60 });
    const idleEvictSeconds =
      idleEviction?.status === "available" ? idleEviction.idleEvictSeconds : -1;
    const preview = await owned.residencyEvictIdle({ node: NODE });

    expect(preview).toMatchObject({ ok: true, dryRun: true, windowSeconds: idleEvictSeconds });
  });

  test("M5: Ops Chat dispatches the preview through the owner-scoped caller", async () => {
    const { owned } = ownerFixture();

    const res = await owned.operatorRunTool({
      name: "llamactl.residency.evictIdle",
      arguments: { node: NODE },
    });

    expect(res.ok).toBe(true);
    expect(res.result).toMatchObject({ ok: true, dryRun: true, windowSeconds: 60 });
    expect(rowFor(res.result as IdleEvictResult, "w1")).toMatchObject({
      action: "would-evict",
      kind: "modelrun",
    });
    expect(readState("w1")?.state).toBe("ready");
  });

  test("G1: an anonymous caller without LLAMACTL_NODE_NAME is still NotServingNode", async () => {
    const result = await router.createCaller({}).residencyEvictIdle({ node: NODE });

    expect(result).toMatchObject({ ok: false, reason: "NotServingNode" });
  });

  test("G2: a node outside the managed owner's ownership is still NotServingNode", async () => {
    const { owned } = ownerFixture();

    const result = await owned.residencyEvictIdle({ node: FOREIGN_NODE });

    expect(result).toMatchObject({ ok: false, reason: "NotServingNode" });
  });

  test("G3: the wet path stays env-scoped and changes nothing without the serving env", async () => {
    const { owned } = ownerFixture();

    const result = await owned.residencyEvictIdle({
      node: NODE,
      targets: [{ workload: "w1", kind: "modelrun" }],
    });

    expect(result).toMatchObject({ ok: false, reason: "NotServingNode" });
    expect(readState("w1")?.state).toBe("ready");
    expect(leases.snapshot("w1").phase).toBe("open");
    expect(idleEvictedAt()).toBeUndefined();
  });

  test("G4: the existing anonymous serving-env preview still uses the node window", async () => {
    process.env["LLAMACTL_NODE_NAME"] = NODE;

    const result = await router.createCaller({}).residencyEvictIdle({ node: NODE });

    expect(result).toMatchObject({ ok: true, dryRun: true, windowSeconds: 60 });
  });
});
