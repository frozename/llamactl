// #284 (DF-11): RED pins for managed `residency profiles`.
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  renderResidencyProfiles,
  type ResidencyDeps,
  type ResidencyProfilesView,
  runResidency,
} from "../src/commands/residency.js";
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
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-profiles-managed-cli-"));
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

function ownerProfilesPayload(node: string): ResidencyProfilesView & { marker: string } {
  return {
    node,
    optedIn: true,
    profiles: [],
    pinned: [],
    duplicateIds: [],
    marker: "owner-profiles",
  };
}

function recordingDeps(error?: Error): {
  deps: ResidencyDeps;
  profilesInputs: { node: string }[];
  nodes: string[];
} {
  const profilesInputs: { node: string }[] = [];
  const nodes: string[] = [];
  const client = {
    residencyProfiles: {
      query(input: { node: string }): Promise<ResidencyProfilesView & { marker: string }> {
        profilesInputs.push(input);
        if (error !== undefined) return Promise.reject(error);
        return Promise.resolve(ownerProfilesPayload(input.node));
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
    profilesInputs,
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

describe("#284 managed residency profiles", () => {
  test("MP1: managed profiles --json queries the owner and preserves the owner payload", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      ["profiles", "--node", "gpu1", "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.profilesInputs).toEqual([{ node: "gpu1" }]);
    expect(parseStdoutJson(stdout)).toMatchObject({ marker: "owner-profiles" });
  });

  test("MP2: managed profiles renders the owner view in text mode", async () => {
    expect(renderResidencyProfiles(ownerProfilesPayload("gpu1"))).toContain("Opted in:");
    const recording = recordingDeps();
    const { code, stdout, stderr } = await runResidencyCaptured(
      ["profiles", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Opted in:");
    expect(stdout).toContain("yes");
    expect(recording.profilesInputs).toEqual([{ node: "gpu1" }]);
  });

  test("MR1: managed profiles refuses the local in-process node", async () => {
    const config = configSchema.freshConfig();
    const localName = localNodeNameFrom(config);
    __setTestSeams({ config });

    const managed = await runResidencyCaptured([
      "profiles",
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

    const control = await runResidencyCaptured(["profiles", "--node", localName, "--json"]);
    expect(`${control.stdout}${control.stderr}`).not.toContain("ManagedOwnerUnavailable");
  });

  test("MR2: managed profiles refuses an unpinned agent before opening the transport", async () => {
    const config = configSchema.freshConfig();
    config.clusters[0]?.nodes.push({ name: "gpu1", endpoint: "https://127.0.0.1:9" });
    __setTestSeams({ config });

    const { code, stdout, stderr } = await runResidencyCaptured([
      "profiles",
      "--node",
      "gpu1",
      "--managed",
    ]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency profiles: ManagedOwnerUnavailable:");
    expect(stderr).toContain("the managed agent must use pinned HTTPS");
  });

  test("MR3: managed profiles reports a dropped owner transport as unavailable", async () => {
    const rejecting = recordingDeps(new Error(TRANSPORT_DROP));
    const json = await runResidencyCaptured(
      ["profiles", "--node", "gpu1", "--managed", "--json"],
      rejecting.deps,
    );

    expect(json.code).toBe(1);
    expect(parseStdoutJson(json.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: "gpu1",
    });

    const text = await runResidencyCaptured(
      ["profiles", "--node", "gpu1", "--managed"],
      rejecting.deps,
    );
    expect(text.code).toBe(1);
    expect(text.stderr).toBe(`residency profiles: ManagedOwnerUnavailable: ${TRANSPORT_DROP}\n`);
  });

  test("MR4: non-managed profiles keeps the raw transport error", async () => {
    const rejecting = recordingDeps(new Error("boom"));
    const { code, stderr } = await runResidencyCaptured(
      ["profiles", "--node", "gpu1"],
      rejecting.deps,
    );

    expect(code).toBe(1);
    expect(stderr).toBe("residency profiles: boom\n");
  });

  test("MH1: residency help documents managed profiles", async () => {
    const { code, stdout } = await runResidencyCaptured(["--help"]);

    expect(code).toBe(0);
    const row = stdout.split("\n").find((line) => line.startsWith("  profiles --node"));
    expect(row).toBeDefined();
    expect(
      row?.startsWith(
        "  profiles --node <name> [--json] [--managed]   Read-only listing of declared residency profiles",
      ),
    ).toBe(true);
    expect(row).toContain("ManagedOwnerUnavailable");
    expect(row).toContain("apply-profile --managed accepts");
  });
});
