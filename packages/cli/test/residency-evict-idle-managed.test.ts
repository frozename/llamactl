// #284 (DF-11): RED pins for managed `residency evict-idle`.
import { configSchema, type NodeClient, workloadSchema, workloadStore } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ResidencyDeps, runResidency } from "../src/commands/residency.js";
import { __resetTestSeams, __setTestSeams, resetGlobals } from "../src/dispatcher.js";
import { mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

const ENV_KEYS = [
  "LLAMACTL_CONFIG",
  "LLAMACTL_WORKLOADS_DIR",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

const TRANSPORT_DROP = "socket hang up: connect ECONNRESET";
const IDLE_EVICTED_AT = "llamactl.io/idle-evicted-at";

type EvictIdleInput = {
  node: string;
  targets?: { workload: string; kind: "modelrun" | "modelhost" }[];
};

type OwnerEvictIdleSuccess = {
  ok: true;
  dryRun: true;
  windowSeconds: 300;
  rows: [
    {
      workload: "owner-only";
      action: "would-evict";
      kind: "modelrun";
      idleSinceMs: 1;
    },
    {
      workload: "busy";
      action: "skipped";
      reason: "SessionsActive";
      detail: "s1";
    },
  ];
  knobScopeWarnings: ["owner-warning"];
};

type OwnerEvictIdleResult =
  | OwnerEvictIdleSuccess
  | { ok: false; reason: string; knobScopeWarnings?: string[] };

let tmp = "";
let workloadsDir = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-evict-idle-managed-cli-"));
  workloadsDir = join(tmp, "workloads");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["LLAMACTL_CONFIG"] = join(tmp, "config.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = workloadsDir;
  process.env["DEV_STORAGE"] = join(tmp, "dev-storage");
  process.env["LLAMACTL_RESIDENCY_STORE"] = join(tmp, "residency", "operations.sqlite");
  Reflect.deleteProperty(process.env, "LLAMACTL_NODE_NAME");
  __resetTestSeams();
  resetGlobals();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  __resetTestSeams();
  resetGlobals();
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  workloadsDir = "";
});

function withCapturedIo<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const stdoutOrig = process.stdout.write.bind(process.stdout);
  const stderrOrig = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };

  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  return fn()
    .then((result) => ({ result, stdout, stderr }))
    .finally(() => {
      process.stdout.write = stdoutOrig;
      process.stderr.write = stderrOrig;
    });
}

async function runResidencyCaptured(
  argv: string[],
  deps?: ResidencyDeps,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const invoke = (): Promise<number> =>
    deps === undefined ? runResidency(argv) : runResidency(argv, deps);
  const { result: code, stdout, stderr } = await withCapturedIo(invoke);
  return { code, stdout, stderr };
}

function parseStdoutJson(stdout: string): Record<string, unknown> | null {
  if (stdout.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function ownerEvictIdlePayload(): OwnerEvictIdleSuccess {
  return {
    ok: true,
    dryRun: true,
    windowSeconds: 300,
    rows: [
      { workload: "owner-only", action: "would-evict", kind: "modelrun", idleSinceMs: 1 },
      { workload: "busy", action: "skipped", reason: "SessionsActive", detail: "s1" },
    ],
    knobScopeWarnings: ["owner-warning"],
  };
}

function recordingDeps(
  error?: Error,
  payload: OwnerEvictIdleResult = ownerEvictIdlePayload(),
): {
  deps: ResidencyDeps;
  inputs: EvictIdleInput[];
  nodes: string[];
} {
  const inputs: EvictIdleInput[] = [];
  const nodes: string[] = [];
  const client = {
    residencyEvictIdle: {
      mutate(input: EvictIdleInput): Promise<OwnerEvictIdleResult> {
        inputs.push(input);
        if (error !== undefined) return Promise.reject(error);
        return Promise.resolve(payload);
      },
    },
  } as unknown as NodeClient;
  return {
    deps: {
      getNodeClientByName: (node: string): NodeClient => {
        nodes.push(node);
        return client;
      },
    },
    inputs,
    nodes,
  };
}

function localNodeNameFrom(config: ReturnType<typeof configSchema.freshConfig>): string {
  const local = config.clusters[0]?.nodes.find(
    (node) => node.endpoint === configSchema.LOCAL_NODE_ENDPOINT,
  );
  if (local === undefined) throw new Error("freshConfig no longer seeds a local node");
  return local.name;
}

function writeOwnerOnlyRun(): void {
  workloadStore.saveWorkload(
    workloadSchema.ModelRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name: "owner-only" },
      spec: {
        node: "local",
        enabled: true,
        restartPolicy: "Always",
        target: { kind: "rel", value: "owner-only/missing.gguf" },
      },
    }),
    workloadsDir,
  );
}

describe("#284 managed residency evict-idle", () => {
  test("ME1: managed evict-idle --json queries the owner without targets or local row substitution", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      ["evict-idle", "--node", "gpu1", "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.inputs).toEqual([{ node: "gpu1" }]);
    expect(recording.inputs[0]).not.toHaveProperty("targets");
    expect(parseStdoutJson(stdout)).toEqual({
      ok: true,
      dryRun: true,
      windowSeconds: 300,
      rows: [
        { workload: "owner-only", action: "would-evict", kind: "modelrun", idleSinceMs: 1 },
        { workload: "busy", action: "skipped", reason: "SessionsActive", detail: "s1" },
      ],
      knobScopeWarnings: ["owner-warning"],
    });
  });

  test("ME2: managed evict-idle renders the owner dry run in text mode", async () => {
    const recording = recordingDeps();
    const { code, stdout, stderr } = await runResidencyCaptured(
      ["evict-idle", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Idle eviction (dry run): window 300s");
    expect(stdout).toContain("Warning: owner-warning");
    expect(stdout).toContain("  owner-only  would-evict  modelrun");
    expect(stdout).not.toContain("NotHeld");
  });

  test("ME3: managed evict-idle refuses --yes before lookup and stamps no local hold", async () => {
    writeOwnerOnlyRun();
    const recording = recordingDeps();
    const { code, stderr } = await runResidencyCaptured(
      ["evict-idle", "--node", "gpu1", "--managed", "--yes"],
      recording.deps,
    );

    expect(code).toBe(1);
    expect(stderr).toContain(
      "residency evict-idle: --managed is a read-only preview; run evict-idle --yes on the owner node",
    );
    expect(recording.nodes).toEqual([]);
    expect(recording.inputs).toEqual([]);
    expect(readFileSync(join(workloadsDir, "owner-only.yaml"), "utf8")).not.toContain(
      IDLE_EVICTED_AT,
    );
  });

  test("ME4: managed evict-idle refuses the local in-process node", async () => {
    const config = configSchema.freshConfig();
    const local = localNodeNameFrom(config);
    __setTestSeams({ config });

    const { code, stdout } = await runResidencyCaptured([
      "evict-idle",
      "--node",
      local,
      "--managed",
      "--json",
    ]);

    expect(code).toBe(1);
    expect(parseStdoutJson(stdout)).toEqual({ reason: "ManagedOwnerUnavailable", node: local });
  });

  test("ME5: managed evict-idle reports owner transport failure as unavailable", async () => {
    const rejectingJson = recordingDeps(new Error(TRANSPORT_DROP));
    const json = await runResidencyCaptured(
      ["evict-idle", "--node", "gpu1", "--managed", "--json"],
      rejectingJson.deps,
    );

    expect(json.code).toBe(1);
    expect(parseStdoutJson(json.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: "gpu1",
    });

    const rejectingText = recordingDeps(new Error(TRANSPORT_DROP));
    const text = await runResidencyCaptured(
      ["evict-idle", "--node", "gpu1", "--managed"],
      rejectingText.deps,
    );

    expect(text.code).toBe(1);
    expect(text.stderr).toContain(
      `residency evict-idle: ManagedOwnerUnavailable: ${TRANSPORT_DROP}`,
    );
  });

  test("ME6: managed evict-idle keeps the owner ok:false rendering", async () => {
    const recording = recordingDeps(undefined, {
      ok: false,
      reason: "Disabled",
      knobScopeWarnings: ["w"],
    });
    const { code, stdout, stderr } = await runResidencyCaptured(
      ["evict-idle", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(1);
    expect(stderr).toContain("residency evict-idle: Disabled");
    expect(stderr).toContain("Warning: w");
    expect(stdout).not.toContain("ManagedOwnerUnavailable");
  });

  test("ME7: evict-idle help documents the managed preview", async () => {
    const { code, stdout } = await runResidencyCaptured(["evict-idle", "--help"]);

    expect(code).toBe(0);
    expect(stdout).toContain(
      "evict-idle --node <name> [--yes] [--json]   Operator-initiated idle eviction",
    );
    expect(stdout).toContain(
      "With --managed, previews the dry run on the named authenticated managed agent (pinned HTTPS or tunnel)",
    );
    expect(stdout).toContain(
      "llamactl residency evict-idle --node <name> [--yes] [--json] [--managed]",
    );
  });
});
