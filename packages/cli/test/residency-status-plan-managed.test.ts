// #284 (DF-11): RED pins for managed `residency status` / `residency plan`.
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
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-managed-cli-"));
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

function nodeFromInput(input: unknown): string {
  return (input as { node: string }).node;
}

function recordingDeps(error?: Error): {
  deps: ResidencyDeps;
  statusInputs: unknown[];
  planInputs: unknown[];
} {
  const statusInputs: unknown[] = [];
  const planInputs: unknown[] = [];
  const client = {
    residencyStatus: {
      query: (input: unknown, _opts?: unknown): Promise<Record<string, unknown>> => {
        statusInputs.push(input);
        if (error !== undefined) return Promise.reject(error);
        return Promise.resolve({
          node: nodeFromInput(input),
          managed: { ownerNodeId: "gpu1" },
          marker: "owner-status",
        });
      },
    },
    residencyPlan: {
      query: (input: unknown, _opts?: unknown): Promise<Record<string, unknown>> => {
        planInputs.push(input);
        if (error !== undefined) return Promise.reject(error);
        return Promise.resolve({
          ok: true,
          noop: true,
          dryRun: true,
          servingNode: "gpu1",
          storeAppliesToNode: true,
          marker: "owner-plan",
        });
      },
    },
  } as unknown as NodeClient;
  return {
    deps: { getNodeClientByName: () => client },
    statusInputs,
    planInputs,
  };
}

function localNodeNameFrom(config: ReturnType<typeof configSchema.freshConfig>): string {
  const local = config.clusters[0]?.nodes.find(
    (node) => node.endpoint === configSchema.LOCAL_NODE_ENDPOINT,
  );
  if (local === undefined) throw new Error("freshConfig no longer seeds a local node");
  return local.name;
}

describe("#284 managed residency status/plan", () => {
  test("S1: managed status queries the owner and preserves the owner payload", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      ["status", "--node", "gpu1", "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.statusInputs).toEqual([{ node: "gpu1" }]);
    expect(parseStdoutJson(stdout)).toMatchObject({
      marker: "owner-status",
      managed: { ownerNodeId: "gpu1" },
    });
  });

  test("S2: managed status forwards includeGenerations", async () => {
    const recording = recordingDeps();
    const { code } = await runResidencyCaptured(
      ["status", "--node", "gpu1", "--managed", "--json", "--include-generations"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.statusInputs).toEqual([{ node: "gpu1", includeGenerations: true }]);
  });

  test("P1: managed plan queries the owner and preserves servingNode", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      ["plan", "--node", "gpu1", "--to", "code", "--from", "chat", "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.planInputs).toEqual([{ node: "gpu1", to: "code", from: "chat" }]);
    expect(parseStdoutJson(stdout)).toMatchObject({ servingNode: "gpu1" });
  });

  test("P2: managed plan omits from when no source profile is given", async () => {
    const recording = recordingDeps();
    const { code } = await runResidencyCaptured(
      ["plan", "--node", "gpu1", "--to", "code", "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.planInputs).toEqual([{ node: "gpu1", to: "code" }]);
  });

  test("R1: managed status refuses the local in-process node", async () => {
    const config = configSchema.freshConfig();
    const localName = localNodeNameFrom(config);
    __setTestSeams({ config });

    const managed = await runResidencyCaptured([
      "status",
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

    const control = await runResidencyCaptured(["status", "--node", localName, "--json"]);
    expect(`${control.stdout}${control.stderr}`).not.toContain("ManagedOwnerUnavailable");
  });

  test("R2: managed plan refuses an unpinned agent before opening the transport", async () => {
    const config = configSchema.freshConfig();
    config.clusters[0]?.nodes.push({ name: "gpu1", endpoint: "https://127.0.0.1:9" });
    __setTestSeams({ config });

    const { code, stdout, stderr } = await runResidencyCaptured([
      "plan",
      "--node",
      "gpu1",
      "--to",
      "code",
      "--managed",
    ]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency plan: ManagedOwnerUnavailable:");
    expect(stderr).toContain("the managed agent must use pinned HTTPS");
  });

  test("R3: managed status reports a dropped owner transport as unavailable", async () => {
    const rejecting = recordingDeps(new Error(TRANSPORT_DROP));
    const json = await runResidencyCaptured(
      ["status", "--node", "gpu1", "--managed", "--json"],
      rejecting.deps,
    );

    expect(json.code).toBe(1);
    expect(parseStdoutJson(json.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: "gpu1",
    });

    const text = await runResidencyCaptured(
      ["status", "--node", "gpu1", "--managed"],
      rejecting.deps,
    );
    expect(text.code).toBe(1);
    expect(text.stderr).toBe(`residency status: ManagedOwnerUnavailable: ${TRANSPORT_DROP}\n`);
  });

  test("H1: residency help documents managed status and plan", async () => {
    const { code, stdout } = await runResidencyCaptured(["--help"]);

    expect(code).toBe(0);
    expect(stdout).toContain("status --node <name> [--json [--include-generations]] [--managed]");
    expect(stdout).toContain(
      "plan --node <name> --to <profile> [--from <profile>] [--json] [--managed]",
    );
  });
});
