// #284 (DF-11) RED: residencyForceUnloadPreview is the read-only tRPC twin
// of residencyForceUnload. It classifies the workload, predicts the lease and
// session fallout, and mutates nothing. These cases reach the procedure through
// the untyped router _def lookup so a missing procedure fails by assertion.
import {
  createResidencyLeases,
  type Lease,
  type ResidencyLeases,
  setResidencyLeaseRegistry,
} from "@llamactl/core/residency/leases";
import {
  createSessionRefcounts,
  setSessionRefcountRegistry,
} from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../../src/router.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { saveModelHost } from "../../src/workload/modelhost-store.js";
import { saveWorkload } from "../../src/workload/store.js";

type ForceUnloadPreviewResult = {
  ok: boolean;
  dryRun?: boolean;
  workload?: string;
  kind?: string;
  source?: string;
  reason?: string;
  detail?: string;
  currentEpoch?: number;
  wouldRevoke?: string[];
  wouldReleaseSessions?: string[];
};

type PreviewInput = {
  workload: string;
  reason: string;
};

type PreviewCaller = {
  residencyForceUnloadPreview: (input: PreviewInput) => Promise<ForceUnloadPreviewResult>;
};

const originalEnv = { ...process.env };
let tmp = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-force-unload-preview-procedure-"));
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: tmp,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "residency-state", "operations.sqlite"),
  });
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  rmSync(tmp, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
});

function routerProcedures(): Record<string, unknown> {
  return (router as unknown as { _def: { procedures: Record<string, unknown> } })._def.procedures;
}

function previewCaller(): PreviewCaller {
  const procs = routerProcedures();
  expect(Object.keys(procs)).toContain("residencyForceUnloadPreview");
  return router.createCaller({});
}

async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected the query to reject");
}

function acquireLease(reg: ResidencyLeases, workload: string): Lease {
  const got = reg.acquire(workload);
  if (!got.ok) {
    throw new Error(`acquire(${workload}) refused: ${got.reason}`);
  }
  return got.lease;
}

function modelRunManifest(name: string): Parameters<typeof saveWorkload>[0] {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name, labels: {}, annotations: {} },
    spec: {
      node: "local",
      enabled: true,
      target: { kind: "rel", value: "fake-org/run.gguf" },
      extraArgs: [],
      workers: [],
      restartPolicy: "Always",
      resources: { expectedMemoryGiB: 12 },
      endpoint: { host: "127.0.0.1", port: 8199 },
      timeoutSeconds: 60,
      gateway: false,
      allowExternalBind: false,
    },
  };
}

function modelHostManifest(name: string): Parameters<typeof saveModelHost>[0] {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: { name, labels: {} },
    spec: {
      engine: "omlx",
      node: "local",
      enabled: true,
      binary: "/usr/local/bin/omlx",
      endpoint: { host: "127.0.0.1", port: 8182 },
      hostedModels: [{ rel: "acme/model.gguf" }],
      extraArgs: [],
      restartPolicy: "Always",
      timeoutSeconds: 60,
    },
  };
}

describe("residencyForceUnloadPreview procedure", () => {
  test("FP1: the procedure is registered as a query", () => {
    const procs = routerProcedures();
    expect(Object.keys(procs)).toContain("residencyForceUnloadPreview");
    const procedure = procs["residencyForceUnloadPreview"] as { _def?: { type?: unknown } };
    expect(procedure._def?.type).toBe("query");
  });

  test("FP2: an open ModelRun predicts lease revocation and session release without mutating", async () => {
    saveWorkload(modelRunManifest("w1"), tmp);
    const reg = createResidencyLeases();
    setResidencyLeaseRegistry(reg);
    const lease = acquireLease(reg, "w1");
    const sessions = createSessionRefcounts({ idleTimeoutMs: 1000, now: () => 0 });
    setSessionRefcountRegistry(sessions);
    const acquired = sessions.acquire("s1", "w1");
    expect(acquired).toMatchObject({ ok: true });

    const result = await previewCaller().residencyForceUnloadPreview({
      workload: "w1",
      reason: "drill",
    });

    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      workload: "w1",
      kind: "modelrun",
      source: "operator",
      reason: "drill",
      wouldRevoke: ["w1#1"],
      wouldReleaseSessions: ["s1"],
    });
    expect(result.currentEpoch).toBe(reg.snapshot("w1").epoch);

    expect(lease.signal.aborted).toBe(false);
    expect(reg.snapshot("w1")).toMatchObject({ phase: "open", active: ["w1#1"] });
    expect(sessions.activeSessions("w1")).toEqual(["s1"]);
  });

  test("FP3: a ModelHost-only manifest classifies as modelhost", async () => {
    saveModelHost(modelHostManifest("h1"), tmp);
    setResidencyLeaseRegistry(createResidencyLeases());

    const result = await previewCaller().residencyForceUnloadPreview({
      workload: "h1",
      reason: "drill",
    });

    expect(result).toMatchObject({ ok: true, dryRun: true, workload: "h1", kind: "modelhost" });
  });

  test("FP4: a workload with no manifest reports UnknownWorkload", async () => {
    setResidencyLeaseRegistry(createResidencyLeases());

    const result = await previewCaller().residencyForceUnloadPreview({
      workload: "ghost",
      reason: "drill",
    });

    expect(result).toMatchObject({
      ok: false,
      dryRun: true,
      reason: "UnknownWorkload",
      workload: "ghost",
    });
  });

  test("FP5: no installed lease registry reports the typed Unavailable detail", async () => {
    saveWorkload(modelRunManifest("w1"), tmp);

    const result = await previewCaller().residencyForceUnloadPreview({
      workload: "w1",
      reason: "drill",
    });

    expect(result).toMatchObject({
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      workload: "w1",
      detail: "no residency lease registry installed; nothing to fence",
    });
  });

  test("FP6: a blank reason rejects BAD_REQUEST", async () => {
    const caller = previewCaller();
    const rejection = await rejectionOf(
      caller.residencyForceUnloadPreview({ workload: "w1", reason: "   " }),
    );

    expect(rejection).toMatchObject({ code: "BAD_REQUEST" });
  });
});
