// #335 batch 109: pin the coarse age buckets and the ModelHost restart/condition
// block that `describe workload` prints. The age strings are the operator's only
// reading of how stale a host's history is, and the day bucket deliberately has
// no "1d" rung (47h is still hours, 48h is already 2d).
import type { ModelHostCondition, ModelHostRuntimeStatus } from "@llamactl/core/engines/conditions";
import type { NodeClient } from "@llamactl/remote";

import { emptyModelHostRuntimeStatus } from "@llamactl/core/engines/conditions";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  formatAge,
  formatHostRuntime,
  runDescribe,
} from "../src/commands/workload.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-runtime-format-"));
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  mkdirSync(process.env["LLAMACTL_WORKLOADS_DIR"], { recursive: true });
  mkdirSync(process.env["LOCAL_AI_RUNTIME_DIR"], { recursive: true });
});

afterEach(() => {
  __resetWorkloadTestSeams();
  process.env = { ...originalEnv };
  rmSync(tmp, { recursive: true, force: true });
});

async function withCapturedIo<T>(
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
  try {
    const result = await fn();
    return { result, stdout, stderr };
  } finally {
    process.stdout.write = stdoutOrig;
    process.stderr.write = stderrOrig;
  }
}

function workloadsDir(): string {
  return process.env["LLAMACTL_WORKLOADS_DIR"]!;
}

function writeModelHostOn(name: string, node: string): void {
  writeFileSync(
    join(workloadsDir(), `${name}.yaml`),
    [
      "apiVersion: llamactl/v1",
      "kind: ModelHost",
      "metadata:",
      `  name: ${name}`,
      "spec:",
      `  node: ${node}`,
      "  engine: omlx",
      "  binary: /opt/omlx/bin/omlx",
      "  endpoint:",
      "    host: 127.0.0.1",
      "    port: 8094",
      "  hostedModels:",
      "    - rel: mlx-community/Qwen3-8B-MLX-4bit",
    ].join("\n") + "\n",
    "utf8",
  );
}

function seedControllerHistory(node: string, name: string, record: unknown): void {
  const dir = join(workloadsDir(), ".modelhost-history", node);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

function seamHostStatus(status: unknown, nowIso = "2026-11-05T12:00:00.000Z"): void {
  __setWorkloadTestSeams({
    now: (): Date => new Date(nowIso),
    getNodeClientByName: (): NodeClient =>
      ({
        modelHostStatus: { query: (): Promise<unknown> => Promise.resolve(status) },
      }) as unknown as NodeClient,
  });
}

function hostRuntime(overrides: Partial<ModelHostRuntimeStatus>): ModelHostRuntimeStatus {
  return { ...emptyModelHostRuntimeStatus(), ...overrides };
}

function condition(overrides: Partial<ModelHostCondition> = {}): ModelHostCondition {
  return {
    type: "ReconcileError",
    status: "True",
    reason: "ApplyFailed",
    message: "engine binary missing",
    firstSeen: "2026-11-05T08:00:00.000Z",
    lastSeen: "2026-11-05T09:30:00.000Z",
    lastTransitionTime: "2026-11-05T08:00:00.000Z",
    count: 7,
    ...overrides,
  };
}

test("A1: formatAge floors a sub-minute age to whole seconds", () => {
  expect(formatAge(0)).toBe("0s");
  expect(formatAge(999)).toBe("0s");
  expect(formatAge(1_000)).toBe("1s");
  expect(formatAge(45_000)).toBe("45s");
  expect(formatAge(MINUTE - 1)).toBe("59s");
});

test("A2: formatAge switches to minutes at exactly 60 seconds", () => {
  expect(formatAge(MINUTE)).toBe("1m");
  expect(formatAge(MINUTE + 59_000)).toBe("1m");
  expect(formatAge(HOUR - 1)).toBe("59m");
});

test("A3: formatAge switches to hours at 60 minutes and stays in hours through 47h", () => {
  expect(formatAge(HOUR)).toBe("1h");
  expect(formatAge(HOUR + 59 * MINUTE)).toBe("1h");
  expect(formatAge(12 * HOUR + 59 * MINUTE + 59_000)).toBe("12h");
  expect(formatAge(47 * HOUR + 59 * MINUTE + 59_000)).toBe("47h");
});

test("A4: formatAge's day bucket opens at 48h and floors whole days", () => {
  expect(formatAge(48 * HOUR - 1)).toBe("47h");
  expect(formatAge(48 * HOUR)).toBe("2d");
  expect(formatAge(71 * HOUR + 59 * MINUTE + 59_000)).toBe("2d");
  expect(formatAge(72 * HOUR)).toBe("3d");
  expect(formatAge(14 * DAY + 6 * HOUR)).toBe("14d");
});

test("A5: formatAge clamps an age ahead of the clock to 0s", () => {
  expect(formatAge(-1)).toBe("0s");
  expect(formatAge(-MINUTE)).toBe("0s");
  expect(formatAge(-DAY)).toBe("0s");
});

test("R1: a host that never restarted prints a bare zero with no tail and no conditions", () => {
  const text = formatHostRuntime(emptyModelHostRuntimeStatus());

  expect(text).toBe("Restarts:   0\n");
  expect(text).not.toContain("Conditions:");
  expect(text).not.toContain("(last");
});

test("R2: a restart with no recorded reason renders the unknown reason", () => {
  const runtime = hostRuntime({
    restarts: 1,
    lastRestartAt: "2026-11-05T09:00:00.000Z",
    lastRestartReason: null,
  });

  expect(formatHostRuntime(runtime)).toBe(
    "Restarts:   1 (last 2026-11-05T09:00:00.000Z, unknown)\n",
  );
});

test("R3: a spec-drift restart names its reason and echoes the stamp verbatim", () => {
  const runtime = hostRuntime({
    restarts: 12,
    lastRestartAt: "2026-11-05T09:00:00.123Z",
    lastRestartReason: "SpecChanged",
  });

  expect(formatHostRuntime(runtime)).toBe(
    "Restarts:   12 (last 2026-11-05T09:00:00.123Z, SpecChanged)\n",
  );
});

test("R4: every condition gets its own block with count, first/last and message", () => {
  const runtime = hostRuntime({
    restarts: 3,
    lastRestartAt: "2026-11-05T09:00:00.000Z",
    lastRestartReason: "SpecChanged",
    conditions: [
      condition(),
      condition({
        type: "OOMKilled",
        reason: "OomKilled",
        message: "cgroup oom_kill 41",
        firstSeen: "2026-11-04T20:00:00.000Z",
        lastSeen: "2026-11-05T09:15:00.000Z",
        count: 2,
      }),
    ],
  });

  expect(formatHostRuntime(runtime)).toBe(
    [
      "Restarts:   3 (last 2026-11-05T09:00:00.000Z, SpecChanged)",
      "Conditions:",
      "  ReconcileError=True ApplyFailed x7 first 2026-11-05T08:00:00.000Z last 2026-11-05T09:30:00.000Z",
      "    engine binary missing",
      "  OOMKilled=True OomKilled x2 first 2026-11-04T20:00:00.000Z last 2026-11-05T09:15:00.000Z",
      "    cgroup oom_kill 41",
      "",
    ].join("\n"),
  );
});

test("R5: a recovered condition keeps its False status and zero count, and no restart tail", () => {
  const runtime = hostRuntime({
    conditions: [condition({ status: "False", reason: "Recovered", count: 0, message: "back up" })],
  });

  expect(formatHostRuntime(runtime)).toBe(
    [
      "Restarts:   0",
      "Conditions:",
      "  ReconcileError=False Recovered x0 first 2026-11-05T08:00:00.000Z last 2026-11-05T09:30:00.000Z",
      "    back up",
      "",
    ].join("\n"),
  );
});

test("D1: describe workload reports the local history source as having no entries", async () => {
  writeModelHostOn("mlx-host", "local");
  seamHostStatus({ state: "Stopped", runtime: emptyModelHostRuntimeStatus() });

  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "mlx-host"]));

  expect(result).toBe(0);
  expect(stdout).toContain(
    "Source:     modelhost.conditions.json on local (no entries)\nRestarts:   0\n",
  );
});

test("D2: describe workload omits the history block when a local host reports no runtime", async () => {
  writeModelHostOn("mlx-host", "local");
  seamHostStatus({ state: "Stopped" });

  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "mlx-host"]));

  expect(result).toBe(0);
  expect(stdout).not.toContain("Source:");
  expect(stdout).not.toContain("Restarts:");
  expect(stdout).not.toContain("NodeHistory:");
  expect(stdout).toContain("LiveStatus:");
});

test("D3: the local history age comes from the newest stamp, not from an older condition", async () => {
  writeModelHostOn("mlx-host", "local");
  seamHostStatus({
    state: "Stopped",
    runtime: hostRuntime({
      restarts: 5,
      lastRestartAt: "2026-11-05T09:00:00.000Z",
      lastRestartReason: "EngineExited",
      conditions: [condition({ lastSeen: "2026-11-05T08:30:00.000Z" })],
    }),
  });

  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "mlx-host"]));

  expect(result).toBe(0);
  expect(stdout).toContain(
    "Source:     modelhost.conditions.json on local (newest 2026-11-05T09:00:00.000Z, 3h ago)\n",
  );
  expect(stdout).toContain("  ReconcileError=True ApplyFailed x7 first");
});

test("D3b: the local history age comes from a condition stamp newer than the last restart", async () => {
  writeModelHostOn("mlx-host", "local");
  seamHostStatus({
    state: "Stopped",
    runtime: hostRuntime({
      restarts: 5,
      lastRestartAt: "2026-11-05T09:00:00.000Z",
      lastRestartReason: "EngineExited",
      conditions: [condition({ lastSeen: "2026-11-05T10:30:00.000Z" })],
    }),
  });

  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "mlx-host"]));

  expect(result).toBe(0);
  expect(stdout).toContain(
    "Source:     modelhost.conditions.json on local (newest 2026-11-05T10:30:00.000Z, 1h ago)\n",
  );
});

test("D4: controller history with an unparseable update stamp prints it without an age", async () => {
  writeModelHostOn("z13-host", "z13");
  seedControllerHistory("z13", "z13-host", {
    node: "z13",
    workload: "z13-host",
    conditions: [],
    restarts: 4,
    lastRestartAt: "2026-11-05T10:00:00.000Z",
    lastRestartReason: "EngineExited",
    updatedAt: "sometime last week",
    lastKnownRunning: true,
  });
  seamHostStatus({ state: "Running" });

  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "z13-host"]));

  expect(result).toBe(0);
  expect(stdout).toContain(
    "Source:     controller history (updated sometime last week)\nRestarts:   4 (last 2026-11-05T10:00:00.000Z, EngineExited)\n",
  );
  expect(stdout).not.toContain("NaN ago");
});

test("D5: a remote host with no runtime in the node payload gets no node history block", async () => {
  writeModelHostOn("z13-host", "z13");
  seedControllerHistory("z13", "z13-host", {
    node: "z13",
    workload: "z13-host",
    conditions: [],
    restarts: 4,
    lastRestartAt: "2026-11-05T10:00:00.000Z",
    lastRestartReason: "EngineExited",
    updatedAt: "2026-11-05T11:00:00.000Z",
    lastKnownRunning: true,
  });
  seamHostStatus({ state: "Running" });

  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "z13-host"]));

  expect(result).toBe(0);
  expect(stdout).toContain(
    "Source:     controller history (updated 2026-11-05T11:00:00.000Z, 1h ago)\n",
  );
  expect(stdout).not.toContain("NodeHistory:");
});
