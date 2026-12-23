import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelRun } from "../../src/workload/schema.js";

import { envForTemp, makeTempRuntime } from "../../../core/test/helpers.js";
import { router } from "../../src/router.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { applyOne, type WorkloadClient } from "../../src/workload/apply.js";

type StatusInput = Parameters<WorkloadClient["serverStatus"]["query"]>[0];
type StartInput = Parameters<WorkloadClient["serverStart"]["subscribe"]>[0];
type StartCallbacks = Parameters<WorkloadClient["serverStart"]["subscribe"]>[1];
type StatusSnapshot = Awaited<ReturnType<WorkloadClient["serverStatus"]["query"]>>;

const ENDPOINT = { host: "127.0.0.1", port: 18211 } as const;
const DEFAULT_ENDPOINT = "http://127.0.0.1:8080";
const DESIRED_ENDPOINT = "http://127.0.0.1:18211";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempWorkloadsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-apply-endpoint-status-"));
  tempDirs.push(dir);
  return dir;
}

function manifest(name: string, endpoint: { host: string; port: number } = ENDPOINT): ModelRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name, labels: {}, annotations: {} },
    spec: {
      node: "z13",
      enabled: true,
      target: { kind: "rel", value: "acme/model.gguf" },
      extraArgs: [],
      workers: [],
      restartPolicy: "Always",
      resources: { expectedMemoryGiB: 1 },
      endpoint: { ...endpoint },
      timeoutSeconds: 5,
      gateway: false,
      allowExternalBind: false,
    },
  };
}

function downStatus(): StatusSnapshot {
  return {
    state: "down",
    rel: null,
    extraArgs: [],
    pid: null,
    host: null,
    port: null,
    binary: null,
    endpoint: DESIRED_ENDPOINT,
  };
}

function foreignDefaultStatus(): StatusSnapshot {
  return {
    state: "up",
    rel: null,
    extraArgs: [],
    pid: null,
    host: null,
    port: null,
    binary: null,
    endpoint: DEFAULT_ENDPOINT,
    listenerPid: 999,
    foreign: true,
  };
}

function foreignDesiredStatus(): StatusSnapshot {
  return {
    ...foreignDefaultStatus(),
    endpoint: DESIRED_ENDPOINT,
  };
}

function makeEndpointProbeClient(desiredEndpointState: "down" | "foreign"): {
  client: WorkloadClient;
  statusInputs: StatusInput[];
  startInputs: StartInput[];
} {
  const statusInputs: StatusInput[] = [];
  const startInputs: StartInput[] = [];
  return {
    statusInputs,
    startInputs,
    client: {
      serverStatus: {
        query: (input): ReturnType<WorkloadClient["serverStatus"]["query"]> => {
          statusInputs.push(input);
          const probesDesiredEndpoint =
            input.endpoint?.host === ENDPOINT.host && input.endpoint.port === ENDPOINT.port;
          if (!probesDesiredEndpoint) return Promise.resolve(foreignDefaultStatus());
          return Promise.resolve(
            desiredEndpointState === "down" ? downStatus() : foreignDesiredStatus(),
          );
        },
      },
      serverStop: { mutate: () => Promise.resolve({ stopped: true }) },
      serverStart: {
        subscribe: (input, callbacks: StartCallbacks): { unsubscribe: () => undefined } => {
          startInputs.push(input);
          queueMicrotask(() => {
            callbacks.onData({
              type: "done",
              result: { ok: true, pid: 4242, endpoint: DESIRED_ENDPOINT },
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
    },
  };
}

test("managed apply probes the manifest endpoint and starts when that endpoint is free", async () => {
  const { client, statusInputs, startInputs } = makeEndpointProbeClient("down");
  const result = await applyOne(manifest("endpoint-free"), () => client, undefined, undefined, {
    workloadsDir: tempWorkloadsDir(),
    managedBudget: { ok: true, budget: 8, reservedAfter: 1 },
  });

  expect(result.error).toBeUndefined();
  expect(result.action).toBe("started");
  expect(result.statusSection.endpoint).toBe(DESIRED_ENDPOINT);
  expect(statusInputs[0]?.endpoint).toEqual(ENDPOINT);
  expect(startInputs[0]?.endpoint).toEqual(ENDPOINT);
});

test("managed apply still refuses replacement when the manifest endpoint is held", async () => {
  const { client, statusInputs, startInputs } = makeEndpointProbeClient("foreign");
  const result = await applyOne(manifest("endpoint-held"), () => client, undefined, undefined, {
    workloadsDir: tempWorkloadsDir(),
    managedBudget: { ok: true, budget: 8, reservedAfter: 1 },
  });

  expect(result.action).toBe("unchanged");
  expect(result.error).toContain("ManagedReplacementRequiresProfile");
  expect(result.statusSection.endpoint).toBe(DESIRED_ENDPOINT);
  expect(statusInputs[0]?.endpoint).toEqual(ENDPOINT);
  expect(startInputs).toHaveLength(0);
});

test("managed apply refuses replacement when another workload's recorded server holds the manifest endpoint", async () => {
  const temp = makeTempRuntime();
  const originalEnv = { ...process.env };
  const holder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  try {
    const heldPort = holder.port;
    if (heldPort === undefined) throw new Error("holder did not bind a port");
    for (const [key, value] of Object.entries(envForTemp(temp))) {
      if (value !== undefined) process.env[key] = value;
    }
    process.env["LLAMA_CPP_HOST"] = "127.0.0.1";
    process.env["LLAMA_CPP_PORT"] = "1";
    // The holder was started imperatively and has no stored manifest, so the
    // PortCollision check cannot see it; the status probe at the manifest
    // endpoint is the only guard. It serves the very rel this apply wants.
    const holderDir = join(temp.runtimeDir, "workloads", "imperative-holder");
    mkdirSync(holderDir, { recursive: true });
    writeFileSync(join(holderDir, "llama-server.pid"), `${String(process.pid)}\n`);
    writeFileSync(
      join(holderDir, "llama-server.state"),
      JSON.stringify({
        rel: "acme/model.gguf",
        extraArgs: [],
        host: "127.0.0.1",
        port: String(heldPort),
        binary: "/opt/bin/llama-server",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        tunedProfile: null,
      }),
    );
    const caller = router.createCaller({});
    const stopInputs: string[] = [];
    const { client: base, startInputs } = makeEndpointProbeClient("down");
    const client: WorkloadClient = {
      ...base,
      serverStatus: { query: (input) => caller.serverStatus(input) },
      serverStop: {
        mutate: (input): Promise<{ stopped: boolean }> => {
          stopInputs.push(input.workload);
          return Promise.resolve({ stopped: true });
        },
      },
    };

    const result = await applyOne(
      manifest("endpoint-held-by-recorded", { host: "127.0.0.1", port: heldPort }),
      () => client,
      undefined,
      undefined,
      {
        workloadsDir: tempWorkloadsDir(),
        managedBudget: { ok: true, budget: 8, reservedAfter: 1 },
      },
    );

    expect(result.action).toBe("unchanged");
    expect(result.error).toContain("ManagedReplacementRequiresProfile");
    expect(result.statusSection.serverPid).toBeNull();
    expect(result.statusSection.conditions[0]?.status).toBe("False");
    expect(result.statusSection.endpoint).toBe(`http://127.0.0.1:${String(heldPort)}`);
    expect(startInputs).toHaveLength(0);
    expect(stopInputs).toHaveLength(0);
    expect(existsSync(join(holderDir, "llama-server.pid"))).toBe(true);
    expect(existsSync(join(holderDir, "llama-server.state"))).toBe(true);
  } finally {
    await holder.stop(true);
    process.env = originalEnv;
    temp.cleanup();
  }
});
