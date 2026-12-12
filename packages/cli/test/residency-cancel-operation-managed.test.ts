// #284 (DF-11): RED pins for managed `residency cancel-operation`.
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
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-cancel-managed-cli-"));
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

function recordingDeps(opts?: { error?: Error; mutateResult?: object; previewResult?: object }): {
  deps: ResidencyDeps;
  nodes: string[];
  mutateInputs: unknown[];
  previewInputs: unknown[];
} {
  const nodes: string[] = [];
  const mutateInputs: unknown[] = [];
  const previewInputs: unknown[] = [];
  const mutateResult = opts?.mutateResult ?? {
    ok: true,
    outcome: "cancel-requested",
    operationId: "op-1",
    detail: "abort delivered",
  };
  const previewResult = opts?.previewResult ?? {
    ok: true,
    dryRun: true,
    outcome: "would-request-cancel",
    operationId: "op-1",
    detail: "in flight here",
  };
  const client = {
    residencyCancelOperation: {
      mutate: (input: unknown): Promise<object> => {
        mutateInputs.push(input);
        if (opts?.error !== undefined) return Promise.reject(opts.error);
        return Promise.resolve(mutateResult);
      },
    },
    residencyCancelOperationPreview: {
      query: (input: unknown, _opts?: unknown): Promise<object> => {
        previewInputs.push(input);
        if (opts?.error !== undefined) return Promise.reject(opts.error);
        return Promise.resolve(previewResult);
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
    nodes,
    mutateInputs,
    previewInputs,
  };
}

function localNodeNameFrom(config: ReturnType<typeof configSchema.freshConfig>): string {
  const local = config.clusters[0]?.nodes.find(
    (node) => node.endpoint === configSchema.LOCAL_NODE_ENDPOINT,
  );
  if (local === undefined) throw new Error("freshConfig no longer seeds a local node");
  return local.name;
}

describe("#284 managed residency cancel-operation", () => {
  test("M1: managed cancel-operation requests the abort on the owner", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      ["cancel-operation", "op-1", "--yes", "--node", "gpu1", "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.mutateInputs).toEqual([{ operationId: "op-1", confirm: true }]);
    expect(recording.previewInputs).toEqual([]);
    expect(parseStdoutJson(stdout)).toMatchObject({
      outcome: "cancel-requested",
      operationId: "op-1",
    });
  });

  test("M2: managed cancel-operation --dry-run previews without delivering the abort", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      ["cancel-operation", "op-1", "--dry-run", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.previewInputs).toEqual([{ operationId: "op-1" }]);
    expect(recording.mutateInputs).toEqual([]);
    expect(stdout).toContain("Cancel preview: op-1 would-request-cancel: in flight here");
    expect(stdout).toContain("Mode: dry-run (no abort delivered, nothing stopped)");
  });

  test("M3: managed cancel-operation without --yes or --dry-run refuses before resolution", async () => {
    const recording = recordingDeps();
    const { code, stderr } = await runResidencyCaptured(
      ["cancel-operation", "op-1", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(1);
    expect(stderr).toContain("refusing without --yes");
    expect(recording.nodes).toEqual([]);
    expect(recording.mutateInputs).toEqual([]);
    expect(recording.previewInputs).toEqual([]);
  });

  test("M4: managed cancel-operation preserves an owner refusal outcome", async () => {
    const recording = recordingDeps({
      mutateResult: {
        ok: false,
        outcome: "not-owned-by-this-process",
        operationId: "op-1",
        detail: "owned elsewhere",
      },
    });
    const { code, stderr } = await runResidencyCaptured(
      ["cancel-operation", "op-1", "--yes", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(1);
    expect(stderr).toBe("residency cancel-operation: not-owned-by-this-process: owned elsewhere\n");
    expect(stderr).not.toContain("ManagedOwnerUnavailable");
  });

  test("R1: managed cancel-operation refuses the local in-process node", async () => {
    const config = configSchema.freshConfig();
    const localName = localNodeNameFrom(config);
    __setTestSeams({ config });

    const managed = await runResidencyCaptured([
      "cancel-operation",
      "op-1",
      "--yes",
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

    const control = await runResidencyCaptured([
      "cancel-operation",
      "op-1",
      "--dry-run",
      "--node",
      localName,
      "--json",
    ]);
    expect(`${control.stdout}${control.stderr}`).not.toContain("ManagedOwnerUnavailable");
  });

  test("R2: managed cancel-operation refuses an unpinned agent before opening the transport", async () => {
    const config = configSchema.freshConfig();
    config.clusters[0]?.nodes.push({ name: "gpu1", endpoint: "https://127.0.0.1:9" });
    __setTestSeams({ config });

    const { code, stdout, stderr } = await runResidencyCaptured([
      "cancel-operation",
      "op-1",
      "--yes",
      "--node",
      "gpu1",
      "--managed",
    ]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency cancel-operation: ManagedOwnerUnavailable:");
    expect(stderr).toContain("the managed agent must use pinned HTTPS");
  });

  test("R3: managed cancel-operation reports a dropped owner transport as unavailable", async () => {
    const rejecting = recordingDeps({ error: new Error(TRANSPORT_DROP) });
    const control = await runResidencyCaptured(
      ["cancel-operation", "op-1", "--yes", "--node", "gpu1"],
      rejecting.deps,
    );
    expect(control.code).toBe(1);
    expect(control.stderr).toBe(`residency cancel-operation: ${TRANSPORT_DROP}\n`);

    const json = await runResidencyCaptured(
      ["cancel-operation", "op-1", "--yes", "--node", "gpu1", "--managed", "--json"],
      rejecting.deps,
    );

    expect(json.code).toBe(1);
    expect(parseStdoutJson(json.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: "gpu1",
    });

    const text = await runResidencyCaptured(
      ["cancel-operation", "op-1", "--yes", "--node", "gpu1", "--managed"],
      rejecting.deps,
    );
    expect(text.code).toBe(1);
    expect(text.stderr).toBe(
      `residency cancel-operation: ManagedOwnerUnavailable: ${TRANSPORT_DROP}\n`,
    );

    const dryRun = await runResidencyCaptured(
      ["cancel-operation", "op-1", "--dry-run", "--node", "gpu1", "--managed"],
      rejecting.deps,
    );
    expect(dryRun.code).toBe(1);
    expect(dryRun.stderr).toBe(
      `residency cancel-operation: ManagedOwnerUnavailable: ${TRANSPORT_DROP}\n`,
    );
  });

  test("H1: residency help documents managed cancel-operation", async () => {
    const { code, stdout } = await runResidencyCaptured(["--help"]);

    expect(code).toBe(0);
    expect(stdout).toContain(
      "cancel-operation <operationId> --yes [--node <name>] [--json] [--dry-run] [--managed]",
    );
  });
});
