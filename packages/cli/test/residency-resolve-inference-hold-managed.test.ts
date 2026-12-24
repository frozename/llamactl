// Managed routing and the read-only preview for `residency resolve-inference-hold`,
// following the force-unload and release-session --managed / --dry-run convention.
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ResidencyDeps, runResidency } from "../src/commands/residency.js";
import { __resetTestSeams, __setTestSeams, resetGlobals } from "../src/dispatcher.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const ENV_KEYS = [
  "LLAMACTL_CONFIG",
  "LLAMACTL_WORKLOADS_DIR",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

const TRANSPORT_DROP = "socket hang up: connect ECONNRESET";

let tmp = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-resolve-hold-cli-"));
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["LLAMACTL_CONFIG"] = join(tmp, "config.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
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
});

async function runResidencyCaptured(
  argv: string[],
  deps?: ResidencyDeps,
): Promise<{ code: number; stdout: string; stderr: string }> {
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
  try {
    const code = deps === undefined ? await runResidency(argv) : await runResidency(argv, deps);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = stdoutOrig;
    process.stderr.write = stderrOrig;
  }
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

type MutateInput = { workload: string; reason: string; confirm: boolean };
type PreviewInput = { workload: string; reason: string };

const RESOLVED = {
  ok: true,
  outcome: "resolved",
  workload: "w1",
  group: "metal",
  holdsDeleted: 2,
  auditSeq: 9,
  fenceCleared: true,
  marker: "owner-resolve",
};

const PREVIEW = {
  ok: true,
  outcome: "would_resolve",
  workload: "w1",
  group: "metal",
  wouldDeleteHoldIds: ["h1", "h2"],
  wouldClearFence: true,
  verification: { idleReads: 3, engineGeneration: "unchanged" },
  marker: "owner-preview",
};

function recordingDeps(
  options: {
    error?: Error;
    mutatePayload?: Record<string, unknown>;
    previewPayload?: Record<string, unknown>;
  } = {},
): {
  deps: ResidencyDeps;
  mutateInputs: MutateInput[];
  previewInputs: PreviewInput[];
  nodes: string[];
} {
  const mutateInputs: MutateInput[] = [];
  const previewInputs: PreviewInput[] = [];
  const nodes: string[] = [];
  const client = {
    residencyResolveInferenceHold: {
      mutate(input: MutateInput): Promise<Record<string, unknown>> {
        mutateInputs.push(input);
        if (options.error !== undefined) return Promise.reject(options.error);
        return Promise.resolve(options.mutatePayload ?? RESOLVED);
      },
    },
    residencyResolveInferenceHoldPreview: {
      query(input: PreviewInput): Promise<Record<string, unknown>> {
        previewInputs.push(input);
        if (options.error !== undefined) return Promise.reject(options.error);
        return Promise.resolve(options.previewPayload ?? PREVIEW);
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
    mutateInputs,
    previewInputs,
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

const WET = ["resolve-inference-hold", "w1", "--reason", "drill", "--yes", "--node", "gpu1"];
const DRY = ["resolve-inference-hold", "w1", "--reason", "drill", "--dry-run", "--node", "gpu1"];

describe("residency resolve-inference-hold --managed", () => {
  test("RM1: the managed resolution mutates the owner and preserves its payload", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      [...WET, "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.nodes).toEqual(["gpu1"]);
    expect(recording.mutateInputs).toEqual([{ workload: "w1", reason: "drill", confirm: true }]);
    expect(recording.previewInputs).toEqual([]);
    expect(parseStdoutJson(stdout)).toEqual(RESOLVED);
  });

  test("RM2: the managed dry run sends only the read-only preview query", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      [...DRY, "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.previewInputs).toEqual([{ workload: "w1", reason: "drill" }]);
    expect(recording.mutateInputs).toEqual([]);
    expect(parseStdoutJson(stdout)).toEqual(PREVIEW);
  });

  test("RM3: the owner's verification refusal passes through unchanged", async () => {
    const recording = recordingDeps({
      mutatePayload: {
        ok: false,
        outcome: "refused",
        workload: "w1",
        fenceCleared: false,
        refusal: {
          reason: "slot_processing",
          detail: "at least one engine slot is still processing",
        },
      },
    });
    const { code, stdout, stderr } = await runResidencyCaptured(
      [...WET, "--managed"],
      recording.deps,
    );

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "residency resolve-inference-hold: slot_processing: at least one engine slot is still processing\n",
    );
  });

  test("RR1: the managed resolution refuses the local in-process node", async () => {
    const config = configSchema.freshConfig();
    const localName = localNodeNameFrom(config);
    __setTestSeams({ config });

    const managed = await runResidencyCaptured([
      "resolve-inference-hold",
      "w1",
      "--reason",
      "drill",
      "--dry-run",
      "--node",
      localName,
      "--managed",
      "--json",
    ]);

    expect(managed.code).toBe(1);
    expect(parseStdoutJson(managed.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: localName,
    });
  });

  test("RR2: the managed resolution refuses an unpinned agent before opening the transport", async () => {
    const config = configSchema.freshConfig();
    config.clusters[0]?.nodes.push({ name: "gpu1", endpoint: "https://127.0.0.1:9" });
    __setTestSeams({ config });

    const { code, stdout, stderr } = await runResidencyCaptured([...WET, "--managed"]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency resolve-inference-hold: ManagedOwnerUnavailable:");
    expect(stderr).toContain("the managed agent must use pinned HTTPS");
  });

  test("RR3: a dropped owner transport reports ManagedOwnerUnavailable", async () => {
    const rejecting = recordingDeps({ error: new Error(TRANSPORT_DROP) });
    const wet = await runResidencyCaptured([...WET, "--managed", "--json"], rejecting.deps);

    expect(wet.code).toBe(1);
    expect(parseStdoutJson(wet.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: "gpu1",
    });

    const dry = await runResidencyCaptured([...DRY, "--managed"], rejecting.deps);

    expect(dry.code).toBe(1);
    expect(dry.stderr).toBe(
      `residency resolve-inference-hold: ManagedOwnerUnavailable: ${TRANSPORT_DROP}\n`,
    );
  });

  test("RR4: the --yes refusal comes before owner resolution or transport", async () => {
    const config = configSchema.freshConfig();
    __setTestSeams({ config });
    const local = await runResidencyCaptured([
      "resolve-inference-hold",
      "w1",
      "--reason",
      "drill",
      "--managed",
      "--node",
      localNodeNameFrom(config),
    ]);

    expect(local.code).toBe(1);
    expect(local.stderr).toContain("residency resolve-inference-hold: refusing without --yes");
    expect(local.stderr).not.toContain("ManagedOwnerUnavailable");

    const recording = recordingDeps();
    const injected = await runResidencyCaptured(
      ["resolve-inference-hold", "w1", "--reason", "drill", "--managed", "--node", "gpu1"],
      recording.deps,
    );

    expect(injected.code).toBe(1);
    expect(recording.nodes).toEqual([]);
    expect(recording.mutateInputs).toEqual([]);
    expect(recording.previewInputs).toEqual([]);
  });

  test("RR5: without --managed a transport error stays raw", async () => {
    const rejecting = recordingDeps({ error: new Error(TRANSPORT_DROP) });
    const { code, stdout, stderr } = await runResidencyCaptured(WET, rejecting.deps);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`residency resolve-inference-hold: ${TRANSPORT_DROP}\n`);
  });
});

describe("residency resolve-inference-hold --dry-run", () => {
  test("RD1: a would-resolve preview prints what it would delete and clear", async () => {
    const recording = recordingDeps();
    const { code, stdout, stderr } = await runResidencyCaptured(DRY, recording.deps);

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(recording.mutateInputs).toEqual([]);
    expect(stdout).toBe(
      [
        "Inference hold resolution preview: w1 (group metal, would delete 2 hold(s))",
        "Would delete: h1, h2",
        "Would unfence: metal",
        "Mode: dry-run (no holds deleted, no leases released, no fence cleared, no audit row written)",
        "",
      ].join("\n"),
    );
  });

  test("RD2: a preview that would leave the fence active exits 1 and names it", async () => {
    const recording = recordingDeps({
      previewPayload: {
        ok: false,
        outcome: "would_not_clear",
        workload: "w1",
        group: "metal",
        wouldDeleteHoldIds: ["h1"],
        wouldClearFence: false,
        error: "the execution group fence would remain active",
      },
    });
    const { code, stdout, stderr } = await runResidencyCaptured(DRY, recording.deps);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "residency resolve-inference-hold: would_not_clear: the execution group fence would remain active\n",
    );
  });

  test("RD3: a preview refusal exits 1 with the owner's reason", async () => {
    const recording = recordingDeps({
      previewPayload: {
        ok: false,
        outcome: "refused",
        workload: "w1",
        refusal: { reason: "engine_unreachable", detail: "no slot state" },
      },
    });
    const json = await runResidencyCaptured([...DRY, "--json"], recording.deps);

    expect(json.code).toBe(1);
    expect(json.stderr).toBe("");
    expect(parseStdoutJson(json.stdout)).toMatchObject({ outcome: "refused" });

    const text = await runResidencyCaptured(DRY, recording.deps);
    expect(text.code).toBe(1);
    expect(text.stderr).toBe(
      "residency resolve-inference-hold: engine_unreachable: no slot state\n",
    );
  });

  test("RD4: --dry-run wins over --yes and never mutates", async () => {
    const recording = recordingDeps();
    const { code } = await runResidencyCaptured([...DRY, "--yes"], recording.deps);

    expect(code).toBe(0);
    expect(recording.previewInputs).toHaveLength(1);
    expect(recording.mutateInputs).toEqual([]);
  });

  test("RH1: residency help documents the managed and dry-run flags", async () => {
    const { code, stdout } = await runResidencyCaptured(["--help"]);

    expect(code).toBe(0);
    expect(stdout).toContain(
      "resolve-inference-hold <workload> --reason <text> --yes [--node <name>] [--json] [--dry-run] [--managed]",
    );
  });
});
