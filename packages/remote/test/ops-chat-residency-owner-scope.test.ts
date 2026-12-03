// Part of #284 (DF-11): owner-scoped Ops Chat reads must use the serving
// caller's managed ownership context. These tests are RED at the pinned base:
// operatorRunTool builds an unscoped caller for read tools, so the managed
// status projection and the owner serving-node provenance are lost.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ManagedAdmissionReadout,
  ManagedLaunchAdmission,
} from "../src/residency/managed-launch-admission.js";

import { router } from "../src/router.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { saveNodeRun } from "../src/workload/noderun-store.js";
import { type ModelRun, ModelRunSchema } from "../src/workload/schema.js";
import { saveWorkload } from "../src/workload/store.js";

const NODE = "gpu1";
const FOREIGN_NODE = "gpu2";
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_OPS_CHAT_AUDIT",
  "LLAMACTL_UNIFIED_PROXY",
  "LLAMACTL_NODE_NAME",
] as const;

let tmp = "";
let workloadsDir = "";
let savedEnv: Record<string, string | undefined> = {};

function runManifest(name: string, node = NODE): ModelRun {
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      annotations: { [PROFILES_ANNOTATION]: "chat" },
    },
    spec: {
      node,
      enabled: true,
      target: { kind: "rel", value: "org/repo/run.gguf" },
      resources: { expectedMemoryGiB: 4 },
    },
    status: {
      phase: "Stopped",
      lastTransitionTime: "2026-01-01T00:00:00.000Z",
    },
  });
}

function ownerFixture(): {
  owned: ReturnType<typeof router.createCaller>;
  readout: ManagedAdmissionReadout;
} {
  const readout: ManagedAdmissionReadout = {
    ownerNodeId: NODE,
    ledger: "available",
    profile: { kind: "selected", profile: "chat" },
    budgetGiB: 24,
    claims: [{ workload: "w1", kind: "ModelRun", state: "resident", allocationGiB: 4 }],
  };
  const managedLaunchAdmission: ManagedLaunchAdmission = {
    run: () => Promise.resolve({ ran: false, detail: "read-only" }),
    ownsNode: (node) => node === NODE,
    ownerNodeId: NODE,
    readStatus: () => readout,
  };
  return { owned: router.createCaller({ managedLaunchAdmission }), readout };
}

type PlanPayload = {
  ok?: boolean;
  servingNode?: string | null;
  storeAppliesToNode?: boolean;
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-opschat-owner-scope-"));
  workloadsDir = join(tmp, "workloads");
  savedEnv = {};
  for (const key of ROUTER_ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LOCAL_AI_RUNTIME_DIR: join(tmp, "runtime"),
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "operations.sqlite"),
    LLAMACTL_OPS_CHAT_AUDIT: join(tmp, "ops-chat.jsonl"),
    LLAMACTL_UNIFIED_PROXY: "0",
  });
  Reflect.deleteProperty(process.env, "LLAMACTL_NODE_NAME");
  saveNodeRun(
    {
      apiVersion: "llamactl/v1",
      kind: "NodeRun",
      metadata: { name: NODE, labels: {} },
      spec: { node: NODE, infra: [], budget: { memoryGiB: 24 } },
    },
    workloadsDir,
  );
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const key of ROUTER_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  tmp = "";
  workloadsDir = "";
  savedEnv = {};
});

describe("owner-scoped residency Ops Chat reads", () => {
  test("residency.status preserves the owner's managed readout", async () => {
    const { owned, readout } = ownerFixture();

    const res = await owned.operatorRunTool({
      name: "llamactl.residency.status",
      arguments: { node: NODE },
    });

    expect(res.ok).toBe(true);
    const result = res.result as { managed?: unknown };
    expect(result.managed).toMatchObject(readout);
    expect(result.managed).toHaveProperty("execution");
    expect(result.managed).toEqual((await owned.residencyStatus({ node: NODE })).managed);
  });

  test("residency.plan preserves owner serving-node provenance", async () => {
    saveWorkload(runManifest("w1"), workloadsDir);
    const { owned } = ownerFixture();
    expect((await owned.residencyPlan({ node: NODE, to: "chat" })).ok).toBe(true);

    const res = await owned.operatorRunTool({
      name: "llamactl.residency.plan",
      arguments: { node: NODE, to: "chat" },
    });

    expect(res.ok).toBe(true);
    const result = res.result as PlanPayload;
    expect(result.ok).toBe(true);
    expect(result.servingNode).toBe(NODE);
    expect(result.storeAppliesToNode).toBe(true);
  });

  test("unowned and anonymous residency reads keep null serving-node provenance", async () => {
    saveWorkload(runManifest("w1"), workloadsDir);
    saveWorkload(runManifest("foreign", FOREIGN_NODE), workloadsDir);
    const { owned } = ownerFixture();

    const foreignStatus = await owned.operatorRunTool({
      name: "llamactl.residency.status",
      arguments: { node: FOREIGN_NODE },
    });
    expect(foreignStatus.ok).toBe(true);
    expect(foreignStatus.result).not.toHaveProperty("managed");

    const foreignPlan = await owned.operatorRunTool({
      name: "llamactl.residency.plan",
      arguments: { node: FOREIGN_NODE, to: "chat" },
    });
    expect(foreignPlan.ok).toBe(true);
    expect((foreignPlan.result as PlanPayload).ok).toBe(true);
    expect((foreignPlan.result as PlanPayload).servingNode).toBeNull();

    const anonymous = router.createCaller({});
    const anonymousPlan = await anonymous.operatorRunTool({
      name: "llamactl.residency.plan",
      arguments: { node: NODE, to: "chat" },
    });
    expect(anonymousPlan.ok).toBe(true);
    expect((anonymousPlan.result as PlanPayload).ok).toBe(true);
    expect((anonymousPlan.result as PlanPayload).servingNode).toBeNull();
  });
});

describe("tools outside the owner-scoped allow-list", () => {
  // Widening the allow-list (e.g. to `true || ...`) would hand mutations such
  // as workloadApply/serverStop the serving agent's managed owner context.
  test("dispatch through an unscoped caller even when the request is owner-scoped", async () => {
    saveWorkload(runManifest("w1"), workloadsDir);
    const { owned } = ownerFixture();
    const contexts: unknown[] = [];
    const original = router.createCaller.bind(router);
    const spy = spyOn(router, "createCaller").mockImplementation(
      (...callerArgs: Parameters<typeof router.createCaller>) => {
        contexts.push(callerArgs[0]);
        return original(...callerArgs);
      },
    );
    try {
      for (const name of ["llamactl.residency.profiles", "llamactl.server.stop"]) {
        contexts.length = 0;
        await owned.operatorRunTool({
          name,
          arguments: { node: NODE, workload: "w1" },
          dryRun: true,
        });
        expect(contexts).toEqual([{}]);
      }

      contexts.length = 0;
      await owned.operatorRunTool({
        name: "llamactl.residency.status",
        arguments: { node: NODE },
      });
      expect(contexts).toHaveLength(1);
      expect(contexts[0]).toHaveProperty("managedLaunchAdmission");
    } finally {
      spy.mockRestore();
    }
  });
});
