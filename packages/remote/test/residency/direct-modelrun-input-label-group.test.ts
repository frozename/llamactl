import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

/**
 * #517 — RED tests for input labels on the direct ModelRun serverStart path:
 * a control-plane apply never stores the ModelRun on the agent, so the labels
 * on the serverStart input must supply the lifecycle group. A non-blank input
 * label wins over the stored ModelRun label and the catalog fallback; a blank
 * one falls through. Every target resolves to a missing .gguf, so the engine
 * never spawns; at base zod strips `labels`, so each RED case fails BY
 * ASSERTION on the refusal text or the recorded row.
 */
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import { ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

const GROUP = "z13-large-gpu";
const OTHER_GROUP = "m4-other";
const GROUP_LABEL = "llamactl.io/residency-group";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const UNCAT = "other/missing.gguf";
const NOW = 1_000_000_000;

type Store = ResidencyOperationStore & ResidencyLifecycleStore;
type SeedRow = { model: string; target: ResidencyState; group?: string };
type RunStartResult = {
  ok: boolean;
  pid: number | null;
  endpoint: string;
  advertisedEndpoint: string;
  tunedProfile: string | null;
  retried: boolean;
  error?: string;
};
type ServerStartInput = Parameters<ReturnType<typeof router.createCaller>["serverStart"]>[0];

const originalEnv = { ...process.env };
let root = "";
let workloadsDir = "";
let runtimeDir = "";
let modelsDir = "";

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

function withStore<T>(fn: (store: Store) => T): T {
  const store = openResidencyOperationStore({ path: storePath() });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function readState(model: string): ResidencyStateRecord | null {
  return withStore((store) => store.getResidencyState(model));
}

function writeRun(
  name: string,
  target: string,
  labels: Readonly<Record<string, string>> = {},
): void {
  saveWorkload(
    ModelRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name, labels },
      spec: {
        node: "local",
        enabled: true,
        target: { kind: "rel", value: target },
      },
    }),
    workloadsDir,
  );
}

async function startRun(
  workload: string,
  target: string,
  labels?: Readonly<Record<string, string>>,
): Promise<RunStartResult> {
  const input = {
    workload,
    target,
    ...(labels !== undefined ? { labels } : {}),
  } as ServerStartInput;
  const stream = await router.createCaller({}).serverStart(input);
  let result: RunStartResult | undefined;
  for await (const event of stream) {
    const done = event as { type?: string; result?: RunStartResult } | null;
    if (done?.type === "done" && done.result !== undefined) {
      result = done.result;
    }
  }
  if (result === undefined) {
    throw new Error(`serverStart(${workload}) stream ended without a done event`);
  }
  return result;
}

function refusal(name: string): string {
  return `residency lifecycle refused ${name} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by peer-qwen in state ready`;
}

beforeEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  root = mkdtempSync(join(tmpdir(), "llamactl-modelrun-input-label-group-"));
  workloadsDir = join(root, "workloads");
  runtimeDir = join(root, "runtime");
  modelsDir = join(root, "models");
  mkdirSync(workloadsDir, { recursive: true });
  mkdirSync(modelsDir, { recursive: true });
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(root, "residency", "operations.sqlite"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_MODELS: modelsDir,
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_NODE_NAME: "local",
  });
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("serverStart input-label residency group", () => {
  test("IL1: an input label supplies the group when no ModelRun manifest is stored", async () => {
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    const result = await startRun("glm-remote", UNCAT, { [GROUP_LABEL]: GROUP });

    expect(result.ok).toBe(false);
    expect(result.pid).toBeNull();
    expect(result.error).toBe(refusal("glm-remote"));
    expect(readState("peer-qwen")?.state).toBe("ready");
  });

  test("IL2: whitespace around an input label is trimmed before the lifecycle row records the group", async () => {
    seed([]);

    const result = await startRun("glm-remote", UNCAT, {
      [GROUP_LABEL]: "  z13-large-gpu  ",
    });

    expect(result.ok).toBe(false);
    expect(result.error ?? "").toMatch(/^Model file not found:/);
    expect(readState("glm-remote")).toMatchObject({
      state: "failed",
      group: GROUP,
    });
  });

  test("IL3: a non-blank input label wins over the stored ModelRun label", async () => {
    writeRun("glm-run", UNCAT, { [GROUP_LABEL]: OTHER_GROUP });
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    const result = await startRun("glm-run", UNCAT, { [GROUP_LABEL]: GROUP });

    expect(result.ok).toBe(false);
    expect(result.pid).toBeNull();
    expect(result.error).toBe(refusal("glm-run"));
    expect(readState("peer-qwen")?.state).toBe("ready");
  });

  describe("guards", () => {
    test("G1: a blank input label falls through to the stored ModelRun label", async () => {
      writeRun("glm-run", UNCAT, { [GROUP_LABEL]: GROUP });
      seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

      const result = await startRun("glm-run", UNCAT, { [GROUP_LABEL]: "   " });

      expect(result.ok).toBe(false);
      expect(result.pid).toBeNull();
      expect(result.error).toBe(refusal("glm-run"));
      expect(readState("peer-qwen")?.state).toBe("ready");
    });

    test("G2: no input labels keep the cataloged-target fallback", async () => {
      seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

      const result = await startRun("glm-adhoc", GLM_REL);

      expect(result.ok).toBe(false);
      expect(result.pid).toBeNull();
      expect(result.error).toBe(refusal("glm-adhoc"));
      expect(readState("peer-qwen")?.state).toBe("ready");
    });
  });
});
