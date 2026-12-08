// #284 (DF-11): RED pins for managed `residency release-session`.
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

const OWNER_OK = {
  ok: true,
  sessionId: "sess-1",
  workload: "owner-w1",
  refs: 0,
  forced: false,
  source: "operator",
  marker: "owner-release",
};

const PREVIEW_OK = {
  ...OWNER_OK,
  dryRun: true,
  marker: "owner-preview",
};

const OWNER_REFUSAL = {
  ok: false,
  reason: "SessionNotFound",
  sessionId: "sess-1",
  detail: "no live session sess-1 (unknown or idled out)",
};

let tmp = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-release-managed-cli-"));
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

type ReleaseSessionMutateInput = { sessionId: string; force: boolean; confirm: boolean };
type ReleaseSessionPreviewInput = { sessionId: string; force: boolean };

type RecordingDepsOptions = {
  mutatePayload?: Record<string, unknown>;
  previewPayload?: Record<string, unknown>;
  error?: Error;
};

function recordingDeps(opts: RecordingDepsOptions = {}): {
  deps: ResidencyDeps;
  mutateInputs: ReleaseSessionMutateInput[];
  previewInputs: ReleaseSessionPreviewInput[];
  nodes: string[];
} {
  const mutateInputs: ReleaseSessionMutateInput[] = [];
  const previewInputs: ReleaseSessionPreviewInput[] = [];
  const nodes: string[] = [];
  const mutatePayload = opts.mutatePayload ?? OWNER_OK;
  const previewPayload = opts.previewPayload ?? PREVIEW_OK;
  const client = {
    residencyReleaseSession: {
      mutate(input: ReleaseSessionMutateInput): Promise<Record<string, unknown>> {
        mutateInputs.push(input);
        if (opts.error !== undefined) return Promise.reject(opts.error);
        return Promise.resolve(mutatePayload);
      },
    },
    residencyReleaseSessionPreview: {
      query(input: ReleaseSessionPreviewInput): Promise<Record<string, unknown>> {
        previewInputs.push(input);
        if (opts.error !== undefined) return Promise.reject(opts.error);
        return Promise.resolve(previewPayload);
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

describe("#284 managed residency release-session", () => {
  test("MS1: managed wet release mutates the owner and preserves the owner payload", async () => {
    const recording = recordingDeps();
    const { code, stdout } = await runResidencyCaptured(
      ["release-session", "sess-1", "--yes", "--node", "gpu1", "--managed", "--json"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(recording.mutateInputs).toEqual([{ sessionId: "sess-1", force: false, confirm: true }]);
    expect(recording.previewInputs).toEqual([]);
    expect(parseStdoutJson(stdout)).toMatchObject({ marker: "owner-release" });
  });

  test("MS2: managed dry run previews the owner without mutating it", async () => {
    const recording = recordingDeps();
    const { code, stdout, stderr } = await runResidencyCaptured(
      ["release-session", "sess-1", "--dry-run", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(recording.previewInputs).toEqual([{ sessionId: "sess-1", force: false }]);
    expect(recording.mutateInputs).toEqual([]);
    expect(stdout).toContain("Release preview: sess-1 (workload owner-w1, 0 in-flight request(s))");
    expect(stdout).toContain("Mode: dry-run (no session released, nothing stopped)");
  });

  test("MS3: managed release refuses without --yes before contacting any node", async () => {
    const recording = recordingDeps();
    const { code, stderr } = await runResidencyCaptured(
      ["release-session", "sess-1", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(1);
    expect(recording.nodes).toEqual([]);
    expect(recording.mutateInputs).toEqual([]);
    expect(recording.previewInputs).toEqual([]);
    expect(stderr).toContain("residency release-session: refusing without --yes");
  });

  test("MS4: the owner's typed release refusal passes through unchanged", async () => {
    const recording = recordingDeps({ mutatePayload: OWNER_REFUSAL });
    const { code, stdout, stderr } = await runResidencyCaptured(
      ["release-session", "sess-1", "--yes", "--node", "gpu1", "--managed"],
      recording.deps,
    );

    expect(code).toBe(1);
    expect(stderr).toBe(
      "residency release-session: SessionNotFound: no live session sess-1 (unknown or idled out)\n",
    );
    expect(`${stdout}${stderr}`).not.toContain("ManagedOwnerUnavailable");
  });

  test("MR1: managed release-session refuses the local in-process node", async () => {
    const config = configSchema.freshConfig();
    const localName = localNodeNameFrom(config);
    __setTestSeams({ config });

    const { code, stdout } = await runResidencyCaptured([
      "release-session",
      "sess-1",
      "--dry-run",
      "--node",
      localName,
      "--managed",
      "--json",
    ]);

    expect(code).toBe(1);
    expect(parseStdoutJson(stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: localName,
    });
  });

  test("MR2: managed release-session refuses an unpinned agent before opening the transport", async () => {
    const config = configSchema.freshConfig();
    config.clusters[0]?.nodes.push({ name: "gpu1", endpoint: "https://127.0.0.1:9" });
    __setTestSeams({ config });

    const { code, stdout, stderr } = await runResidencyCaptured([
      "release-session",
      "sess-1",
      "--yes",
      "--node",
      "gpu1",
      "--managed",
    ]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency release-session: ManagedOwnerUnavailable:");
    expect(stderr).toContain("the managed agent must use pinned HTTPS");
  });

  test("MR3: managed release-session reports a dropped owner transport as unavailable", async () => {
    const rejecting = recordingDeps({ error: new Error(TRANSPORT_DROP) });
    const wet = await runResidencyCaptured(
      ["release-session", "sess-1", "--yes", "--node", "gpu1", "--managed", "--json"],
      rejecting.deps,
    );

    expect(wet.code).toBe(1);
    expect(parseStdoutJson(wet.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: "gpu1",
    });

    const dry = await runResidencyCaptured(
      ["release-session", "sess-1", "--dry-run", "--node", "gpu1", "--managed", "--json"],
      rejecting.deps,
    );

    expect(dry.code).toBe(1);
    expect(parseStdoutJson(dry.stdout)).toEqual({
      reason: "ManagedOwnerUnavailable",
      node: "gpu1",
    });

    const text = await runResidencyCaptured(
      ["release-session", "sess-1", "--yes", "--node", "gpu1", "--managed"],
      rejecting.deps,
    );
    expect(text.code).toBe(1);
    expect(text.stderr).toBe(
      `residency release-session: ManagedOwnerUnavailable: ${TRANSPORT_DROP}\n`,
    );
  });

  test("MR4: non-managed release-session keeps the raw transport error", async () => {
    const rejecting = recordingDeps({ error: new Error("boom") });
    const { code, stderr } = await runResidencyCaptured(
      ["release-session", "sess-1", "--yes", "--node", "gpu1"],
      rejecting.deps,
    );

    expect(code).toBe(1);
    expect(stderr).toBe("residency release-session: boom\n");
  });

  test("MH1: residency help documents managed release-session", async () => {
    const { code, stdout } = await runResidencyCaptured(["--help"]);

    expect(code).toBe(0);
    const row = stdout.split("\n").find((line) => line.startsWith("  release-session <sessionId>"));
    expect(row).toBeDefined();
    expect(
      row?.startsWith(
        "  release-session <sessionId> --yes [--force] [--node <name>] [--json] [--dry-run] [--managed]   ",
      ),
    ).toBe(true);
    expect(row).toContain("ManagedOwnerUnavailable");
  });
});
