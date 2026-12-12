// #284 (DF-11): RED pins for managed `residency force-unload`.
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

const OWNER_REFUSAL = {
  ok: false,
  reason: "Unavailable",
  detail: "no residency lease registry installed",
};

let tmp = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-force-managed-cli-"));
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

type ForceUnloadMutateInput = { workload: string; reason: string; confirm: boolean };
type ForceUnloadPreviewInput = { workload: string; reason: string };

function ownerMutatePayload(input: ForceUnloadMutateInput): Record<string, unknown> {
  return {
    ok: true,
    workload: input.workload,
    kind: "modelrun",
    epoch: 4,
    revoked: ["l1"],
    releasedSessions: [],
    source: "operator",
    reason: input.reason,
    marker: "owner-unload",
  };
}

function ownerPreviewPayload(input: ForceUnloadPreviewInput): Record<string, unknown> {
  return {
    ok: true,
    workload: input.workload,
    kind: "modelrun",
    currentEpoch: 4,
    wouldRevoke: ["l1"],
    wouldReleaseSessions: [],
    source: "operator",
    reason: input.reason,
    marker: "owner-preview",
  };
}

function recordingDeps(
  error?: Error,
  mutatePayloadOverride?: Record<string, unknown>,
): {
  deps: ResidencyDeps;
  mutateInputs: ForceUnloadMutateInput[];
  previewInputs: ForceUnloadPreviewInput[];
  nodes: string[];
} {
  const mutateInputs: ForceUnloadMutateInput[] = [];
  const previewInputs: ForceUnloadPreviewInput[] = [];
  const nodes: string[] = [];
  const client = {
    residencyForceUnload: {
      mutate(input: ForceUnloadMutateInput): Promise<Record<string, unknown>> {
        mutateInputs.push(input);
        if (error !== undefined) return Promise.reject(error);
        return Promise.resolve(mutatePayloadOverride ?? ownerMutatePayload(input));
      },
    },
    residencyForceUnloadPreview: {
      query(input: ForceUnloadPreviewInput): Promise<Record<string, unknown>> {
        previewInputs.push(input);
        if (error !== undefined) return Promise.reject(error);
        return Promise.resolve(ownerPreviewPayload(input));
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

describe("#284 managed residency force-unload", () => {
  test("FM1: managed wet force-unload mutates the owner and preserves the owner payload", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      ["force-unload", "w1", "--reason", "drill", "--yes", "--node", "gpu1", "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.mutateInputs).toEqual([{ workload: "w1", reason: "drill", confirm: true }]);
    expect(recording.previewInputs).toEqual([]);
    expect(parseStdoutJson(stdout)).toMatchObject({ marker: "owner-unload" });
  });

  test("FM2: managed dry run previews the owner without mutating it", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      [
        "force-unload",
        "w1",
        "--reason",
        "drill",
        "--dry-run",
        "--node",
        "gpu1",
        "--managed",
        "--json",
      ],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.previewInputs).toEqual([{ workload: "w1", reason: "drill" }]);
    expect(recording.mutateInputs).toEqual([]);
    expect(parseStdoutJson(stdout)).toMatchObject({ marker: "owner-preview" });
  });

  test("FM3: the owner's typed force-unload refusal passes through unchanged", async () => {
    const recording = recordingDeps(undefined, OWNER_REFUSAL);
    const { code, stdout, stderr } = await runResidencyCaptured(
      ["force-unload", "w1", "--reason", "drill", "--yes", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "residency force-unload: Unavailable: no residency lease registry installed\n",
    );
    expect(stderr).not.toContain("ManagedOwnerUnavailable");
  });

  test("FR1: managed force-unload refuses the local in-process node", async () => {
    const config = configSchema.freshConfig();
    const localName = localNodeNameFrom(config);
    __setTestSeams({ config });

    const managed = await runResidencyCaptured([
      "force-unload",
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

    const control = await runResidencyCaptured([
      "force-unload",
      "w1",
      "--reason",
      "drill",
      "--dry-run",
      "--node",
      localName,
      "--json",
    ]);
    expect(`${control.stdout}${control.stderr}`).not.toContain("ManagedOwnerUnavailable");
  });

  test("FR2: managed force-unload refuses an unpinned agent before opening the transport", async () => {
    const config = configSchema.freshConfig();
    config.clusters[0]?.nodes.push({ name: "gpu1", endpoint: "https://127.0.0.1:9" });
    __setTestSeams({ config });

    const { code, stdout, stderr } = await runResidencyCaptured([
      "force-unload",
      "w1",
      "--reason",
      "drill",
      "--yes",
      "--node",
      "gpu1",
      "--managed",
    ]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency force-unload: ManagedOwnerUnavailable:");
    expect(stderr).toContain("the managed agent must use pinned HTTPS");
  });

  test("FR3: managed force-unload reports a dropped owner transport as unavailable", async () => {
    const rejecting = recordingDeps(new Error(TRANSPORT_DROP));
    const wet = await runResidencyCaptured(
      ["force-unload", "w1", "--reason", "drill", "--yes", "--node", "gpu1", "--managed", "--json"],
      rejecting.deps,
    );

    expect(wet.code).toBe(1);
    expect(parseStdoutJson(wet.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: "gpu1",
    });

    const dry = await runResidencyCaptured(
      ["force-unload", "w1", "--reason", "drill", "--dry-run", "--node", "gpu1", "--managed"],
      rejecting.deps,
    );

    expect(dry.code).toBe(1);
    expect(dry.stderr).toBe(`residency force-unload: ManagedOwnerUnavailable: ${TRANSPORT_DROP}\n`);
  });

  test("FR4: the --yes refusal is ordered before managed owner resolution or transport", async () => {
    const config = configSchema.freshConfig();
    const localName = localNodeNameFrom(config);
    __setTestSeams({ config });

    const local = await runResidencyCaptured([
      "force-unload",
      "w1",
      "--reason",
      "drill",
      "--managed",
      "--node",
      localName,
    ]);

    expect(local.code).toBe(1);
    expect(local.stderr).toContain("residency force-unload: refusing without --yes");
    expect(local.stderr).not.toContain("ManagedOwnerUnavailable");

    const recording = recordingDeps();
    const injected = await runResidencyCaptured(
      ["force-unload", "w1", "--reason", "drill", "--managed", "--node", "gpu1"],
      recording.deps,
    );

    expect(injected.code).toBe(1);
    expect(injected.stderr).toContain("residency force-unload: refusing without --yes");
    expect(recording.mutateInputs).toEqual([]);
    expect(recording.previewInputs).toEqual([]);
  });

  test("FR5 regression guard: non-managed force-unload keeps the raw transport error", async () => {
    const rejecting = recordingDeps(new Error(TRANSPORT_DROP));
    const { code, stdout, stderr } = await runResidencyCaptured(
      ["force-unload", "w1", "--reason", "drill", "--yes", "--node", "gpu1"],
      rejecting.deps,
    );

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`residency force-unload: ${TRANSPORT_DROP}\n`);
  });

  test("FH1: residency help documents managed force-unload", async () => {
    const { code, stdout } = await runResidencyCaptured(["--help"]);

    expect(code).toBe(0);
    expect(stdout).toContain(
      "force-unload <workload> --reason <text> --yes [--node <name>] [--json] [--dry-run] [--managed]",
    );
  });
});
