// Part of #519: `apply --evict` / the `llamactl.io/evict` annotation on a node
// whose only NodeRun file fails NodeRun validation refuses fail-closed with
// EvictMinResidencyUnknown ("its residency readiness could not be verified")
// instead of evicting blind: the caller's node-residency lookup returns
// undefined for an invalid NodeRun, and apply cannot tell "policy disabled"
// from "policy unreadable". At the pinned base the evict pipeline never scans
// the workloads dir for invalid NodeRun files, so the refusal cases fail by
// assertion (the eviction proceeds) while the guard cases (a valid NodeRun for
// the node, a foreign invalid file, a caller with no residency lookup at all)
// already pass.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelHostManifest } from "../../src/workload/modelhost-schema.js";
import type { ModelRun } from "../../src/workload/schema.js";

import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import {
  applyOne,
  applyOneModelHost,
  type ApplyResult,
  type WorkloadClient,
} from "../../src/workload/apply.js";
import { saveWorkload } from "../../src/workload/store.js";

type WorkloadState = { up: boolean; rel: string; args: string[] };
type WorkloadStateMap = Map<string, WorkloadState>;

function makeClient(state: WorkloadStateMap): WorkloadClient {
  return {
    serverStatus: {
      query: ({ workload }): ReturnType<WorkloadClient["serverStatus"]["query"]> => {
        const s = state.get(workload);
        return Promise.resolve(
          s
            ? {
                state: "up",
                pid: 1,
                rel: s.rel,
                extraArgs: s.args,
                host: "127.0.0.1",
                port: 8181,
                binary: null,
                endpoint: "http://127.0.0.1:8181",
              }
            : {
                state: "down",
                pid: null,
                rel: null,
                extraArgs: [],
                host: null,
                port: null,
                binary: null,
                endpoint: "http://127.0.0.1:8181",
              },
        );
      },
    },
    serverStop: {
      mutate: ({ workload }): Promise<{ stopped: boolean }> => {
        state.delete(workload);
        return Promise.resolve({ stopped: true });
      },
    },
    serverStart: {
      subscribe: ({ workload, target, extraArgs }, callbacks): { unsubscribe: () => undefined } => {
        state.set(workload, { up: true, rel: target, args: extraArgs ?? [] });
        queueMicrotask(() => {
          callbacks.onData({
            type: "done",
            result: { ok: true, pid: 100, endpoint: "http://127.0.0.1:8181" },
          });
          callbacks.onComplete();
        });
        return { unsubscribe: () => undefined };
      },
    },
    modelHostStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
    modelHostStop: { mutate: () => Promise.resolve({ stopped: true }) },
    modelHostStatus: { query: () => Promise.resolve({ state: "Stopped", pid: null }) },
    rpcServerStart: { subscribe: () => ({ unsubscribe: () => undefined }) },
    rpcServerStop: { mutate: () => Promise.resolve({ stopped: true }) },
    rpcServerDoctor: { query: () => Promise.resolve({ ok: true, path: "", llamaCppBin: "" }) },
  };
}

function makeRecordingClient(state: WorkloadStateMap): {
  client: WorkloadClient;
  stops: string[];
  starts: string[];
} {
  const stops: string[] = [];
  const starts: string[] = [];
  const base = makeClient(state);
  const client: WorkloadClient = {
    ...base,
    serverStop: {
      mutate: (input): Promise<unknown> => {
        stops.push(input.workload);
        return base.serverStop.mutate(input);
      },
    },
    serverStart: {
      subscribe: (input, callbacks): UnsubscribableLike => {
        starts.push(input.workload);
        return base.serverStart.subscribe(input, callbacks);
      },
    },
  };
  return { client, stops, starts };
}

type UnsubscribableLike = ReturnType<WorkloadClient["serverStart"]["subscribe"]>;

const mkManifest = (
  name: string,
  overrides: Partial<{
    annotations: Record<string, string>;
    enabled: boolean;
    port: number;
    ram: number;
    node: string;
  }> = {},
): ModelRun => ({
  apiVersion: "llamactl/v1",
  kind: "ModelRun",
  metadata: { name, labels: {}, annotations: overrides.annotations ?? {} },
  spec: {
    node: overrides.node ?? "local",
    enabled: overrides.enabled ?? true,
    target: { kind: "rel", value: `${name}.gguf` },
    extraArgs: [],
    workers: [],
    restartPolicy: "Always",
    gateway: false,
    allowExternalBind: false,
    timeoutSeconds: 60,
    endpoint: { host: "127.0.0.1", port: overrides.port ?? 8181 },
    resources: { expectedMemoryGiB: overrides.ram ?? 8 },
  },
});

// The options the production lookups return when the only NodeRun for the
// node is invalid: no budget key, and a node-residency lookup that yields
// undefined (listNodeRuns skips files that fail validation, so the caller's
// by-name lookup finds nothing for the node).
type ApplyOneOptsLike = Parameters<typeof applyOne>[4];

function policyOpts(workloadsDir: string): ApplyOneOptsLike {
  return {
    workloadsDir,
    getNodeBudgetGiB: () => 32,
    getNodeResidency: () => undefined,
  };
}

// The standard fixture: victim 'a' saved and up in the fake state, then
// 'b' applied with llamactl.io/evict: a on a distinct port.
function seedVictim(tmp: string): {
  workloadsDir: string;
  client: WorkloadClient;
  stops: string[];
  starts: string[];
} {
  const workloadsDir = join(tmp, "workloads");
  saveWorkload(mkManifest("a"), workloadsDir);
  const state: WorkloadStateMap = new Map([["a", { up: true, rel: "a.gguf", args: [] }]]);
  const { client, stops, starts } = makeRecordingClient(state);
  return { workloadsDir, client, stops, starts };
}

async function applyEvictingB(
  client: WorkloadClient,
  opts: ApplyOneOptsLike,
): Promise<ApplyResult> {
  return await applyOne(
    mkManifest("b", { annotations: { "llamactl.io/evict": "a" }, port: 8090 }),
    () => client,
    undefined,
    undefined,
    opts,
  );
}

async function inTempDir(fn: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "llamactl-evict-invalid-noderun-"));
  try {
    await fn(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// NodeRuns share the workloads dir with ModelRun files (defaultNodeRunsDir
// === defaultWorkloadsDir), so the invalid fixtures land beside the manifests.
function writeNodeRunFile(workloadsDir: string, entry: string, yaml: string): void {
  writeFileSync(join(workloadsDir, entry), yaml);
}

// The canonical invalid file: out-of-range residency knob, valid metadata.
const INVALID_LOCAL_NODERUN = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: local
spec:
  node: local
  residency:
    minResidencySeconds: -5
`;

// Valid, knob-less NodeRun for the local node.
const VALID_LOCAL_NODERUN = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: local
spec:
  node: local
`;

// Invalid file whose metadata.name is "local" but whose file stem is not:
// only a by-name match can catch it.
const INVALID_TUNING_NODERUN = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: local
spec:
  node: local
  residency:
    minResidencySeconds: -5
`;

// Invalid file whose stem is "local" but whose metadata.name fails the name
// regex: only a by-file-stem match can catch it.
const INVALID_STEM_NODERUN = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: Local_Bad
spec:
  node: local
  residency:
    minResidencySeconds: -5
`;

// Invalid file for a different node entirely: never gates a "local" evict.
const INVALID_OTHER_NODERUN = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: other
spec:
  node: other
  residency:
    minResidencySeconds: -5
`;

// The False EvictMinResidencyUnknown condition the MCP and Ops Chat mappers
// key off of; undefined when the apply neither refused nor stamped it.
function findUnknownRefusal(
  result: ApplyResult,
): ApplyResult["statusSection"]["conditions"][number] | undefined {
  return result.statusSection.conditions.find(
    (condition) => condition.status === "False" && condition.reason === "EvictMinResidencyUnknown",
  );
}

function mkModelHostManifest(name: string, evict: string, binary: string): ModelHostManifest {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: { name, annotations: { "llamactl.io/evict": evict } },
    spec: {
      engine: "omlx",
      node: "local",
      enabled: true,
      binary,
      endpoint: { host: "127.0.0.1", port: 18094 },
      hostedModels: [{ rel: `${name}.gguf` }],
      extraArgs: [],
      restartPolicy: "Always",
      timeoutSeconds: 60,
    },
  };
}

describe("#519 apply --evict with an invalid NodeRun file", () => {
  const RESIDENCY_ENV_KEYS = ["LLAMACTL_NODE_NAME", "LLAMACTL_RESIDENCY_STORE"] as const;
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedEnv = {};
    for (const key of RESIDENCY_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      Reflect.deleteProperty(process.env, key);
    }
  });

  afterEach(() => {
    for (const key of RESIDENCY_ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  });

  test("R1: an invalid canonical local.yaml refuses the evict EvictMinResidencyUnknown", async () => {
    await inTempDir(async (tmp) => {
      const { workloadsDir, client, stops, starts } = seedVictim(tmp);
      writeNodeRunFile(workloadsDir, "local.yaml", INVALID_LOCAL_NODERUN);
      const result = await applyEvictingB(client, policyOpts(workloadsDir));
      expect(findUnknownRefusal(result)).toBeDefined();
      const error = result.error ?? "";
      expect(error.startsWith("refusing to evict 'a': ")).toBe(true);
      expect(error).toContain("NodeRun file 'local.yaml'");
      expect(error).toContain("failed validation");
      // The why part matches the /^its residency readiness could not be
      // verified \([\s\S]*\)$/ pattern the MCP and Ops Chat mappers use.
      const suffix = "; no eviction, stop, or start was attempted";
      expect(error.endsWith(suffix)).toBe(true);
      const why = error.slice("refusing to evict 'a': ".length, error.length - suffix.length);
      expect(why).toMatch(/^its residency readiness could not be verified \([\s\S]*\)$/);
      expect(stops).toEqual([]);
      expect(starts).toEqual([]);
    });
  });

  test("R2: an invalid non-canonical file with metadata.name 'local' refuses the evict", async () => {
    await inTempDir(async (tmp) => {
      const { workloadsDir, client, stops, starts } = seedVictim(tmp);
      writeNodeRunFile(workloadsDir, "zz-local-tuning.yaml", INVALID_TUNING_NODERUN);
      const result = await applyEvictingB(client, policyOpts(workloadsDir));
      expect(findUnknownRefusal(result)).toBeDefined();
      const error = result.error ?? "";
      expect(error).toContain("NodeRun file 'zz-local-tuning.yaml'");
      expect(stops).toEqual([]);
      expect(starts).toEqual([]);
    });
  });

  test("R3: an invalid local.yaml whose metadata.name fails the regex refuses by file stem", async () => {
    await inTempDir(async (tmp) => {
      const { workloadsDir, client, stops, starts } = seedVictim(tmp);
      writeNodeRunFile(workloadsDir, "local.yaml", INVALID_STEM_NODERUN);
      const result = await applyEvictingB(client, policyOpts(workloadsDir));
      expect(findUnknownRefusal(result)).toBeDefined();
      const error = result.error ?? "";
      expect(error).toContain("NodeRun file 'local.yaml'");
      expect(stops).toEqual([]);
      expect(starts).toEqual([]);
    });
  });

  test("R4: the ModelHost replacement path refuses on an invalid local.yaml too", async () => {
    await inTempDir(async (tmp) => {
      const prevRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
      process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
      try {
        const workloadsDir = join(tmp, "workloads");
        saveWorkload(mkManifest("a"), workloadsDir);
        writeNodeRunFile(workloadsDir, "local.yaml", INVALID_LOCAL_NODERUN);
        const fakeBinary = join(tmp, "omlx");
        writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n");
        const state: WorkloadStateMap = new Map([["a", { up: true, rel: "a.gguf", args: [] }]]);
        const { client: rec, stops, starts } = makeRecordingClient(state);
        const hostStops: string[] = [];
        const hostStarts: string[] = [];
        const client: WorkloadClient = {
          ...rec,
          modelHostStop: {
            mutate: (input): Promise<unknown> => {
              hostStops.push(input.workload);
              return rec.modelHostStop.mutate(input);
            },
          },
          modelHostStart: {
            subscribe: (input, callbacks): UnsubscribableLike => {
              hostStarts.push(input.workload);
              queueMicrotask(() => {
                callbacks.onData({
                  type: "done",
                  result: { ok: true, pid: 12345, state: "Running" },
                });
                callbacks.onComplete();
              });
              return { unsubscribe: () => undefined };
            },
          },
        };
        const outcome = await applyOneModelHost(
          mkModelHostManifest("host-b", "a", fakeBinary),
          () => client,
          undefined,
          {
            workloadsDir,
            getNodeBudgetGiB: () => 32,
            getNodeResidency: () => undefined,
          },
        );
        expect(outcome.ok).toBe(false);
        if (outcome.ok) return;
        expect(outcome.error).toContain("its residency readiness could not be verified (");
        expect(outcome.error).toContain("NodeRun file 'local.yaml'");
        expect(stops).toEqual([]);
        expect(starts).toEqual([]);
        expect(hostStops).toEqual([]);
        expect(hostStarts).toEqual([]);
      } finally {
        if (prevRuntimeDir === undefined) {
          Reflect.deleteProperty(process.env, "LOCAL_AI_RUNTIME_DIR");
        } else {
          process.env["LOCAL_AI_RUNTIME_DIR"] = prevRuntimeDir;
        }
      }
    });
  });

  // G1-G3 pass on the base and must keep passing after the fix: the gate is
  // fail-closed only for the victim's own unreadable NodeRun, never for a
  // valid policy, a foreign node's file, or a caller that opted out.
  test("G1: a valid local.yaml beside an invalid duplicate keeps the eviction working", async () => {
    await inTempDir(async (tmp) => {
      const { workloadsDir, client, stops, starts } = seedVictim(tmp);
      writeNodeRunFile(workloadsDir, "local.yaml", VALID_LOCAL_NODERUN);
      writeNodeRunFile(workloadsDir, "local-old.yaml", INVALID_TUNING_NODERUN);
      const result = await applyEvictingB(client, policyOpts(workloadsDir));
      expect(
        result.statusSection.conditions.some((c) => c.reason === "EvictMinResidencyUnknown"),
      ).toBe(false);
      expect(stops).toEqual(["a"]);
      expect(starts).toEqual(["b"]);
    });
  });

  test("G2: an invalid file for another node does not gate a local evict", async () => {
    await inTempDir(async (tmp) => {
      const { workloadsDir, client, stops, starts } = seedVictim(tmp);
      writeNodeRunFile(workloadsDir, "other.yaml", INVALID_OTHER_NODERUN);
      const result = await applyEvictingB(client, policyOpts(workloadsDir));
      expect(
        result.statusSection.conditions.some((c) => c.reason === "EvictMinResidencyUnknown"),
      ).toBe(false);
      expect(stops).toEqual(["a"]);
      expect(starts).toEqual(["b"]);
    });
  });

  test("G3: a caller with no getNodeResidency lookup at all opts out of the gate", async () => {
    await inTempDir(async (tmp) => {
      const { workloadsDir, client, stops, starts } = seedVictim(tmp);
      writeNodeRunFile(workloadsDir, "local.yaml", INVALID_LOCAL_NODERUN);
      const result = await applyEvictingB(client, {
        workloadsDir,
        getNodeBudgetGiB: () => 32,
      });
      expect(
        result.statusSection.conditions.some((c) => c.reason === "EvictMinResidencyUnknown"),
      ).toBe(false);
      expect(stops).toEqual(["a"]);
      expect(starts).toEqual(["b"]);
    });
  });
});
