import type { NodeClient } from "@llamactl/remote";

import { expect, mock, spyOn, test } from "bun:test";

import { runResidency } from "../src/commands/residency.js";

type CapturedWriteCall = readonly unknown[];

function writtenText(calls: readonly CapturedWriteCall[]): string {
  return calls
    .map(([chunk]) => {
      if (typeof chunk === "string") return chunk;
      if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString("utf8");
      return String(chunk);
    })
    .join("");
}

interface ControlRun {
  exitCode: number;
  mutate: ReturnType<typeof mock<() => Promise<Record<string, unknown>>>>;
  stdoutText: string;
  stderrText: string;
}

async function runControl(args: string[], payload: Record<string, unknown>): Promise<ControlRun> {
  const mutate = mock(() => Promise.resolve(payload));
  const client = { residencyControl: { mutate } } as unknown as NodeClient;
  const getNodeClientByName = mock(() => client);
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const exitCode = await runResidency(args, { getNodeClientByName });
    return {
      exitCode,
      mutate,
      stdoutText: writtenText(stdout.mock.calls),
      stderrText: writtenText(stderr.mock.calls),
    };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

test("R1: unload refusal explains plural active leases and the drain wait flag", async () => {
  const run = await runControl(["unload", "model", "--node", "gpu1", "--execute", "--yes"], {
    ok: false,
    action: "unload",
    node: "gpu1",
    workload: "model",
    reason: "LeasesActive",
    activeCount: 2,
  });

  expect(run.exitCode).toBe(1);
  expect(run.stderrText).toBe(
    "residency unload: LeasesActive (2 active leases; add --wait-seconds <1-60> to drain them first)\n",
  );
  expect(run.stdoutText).toBe("");
});

test("R2: unload refusal singularizes one active lease", async () => {
  const run = await runControl(["unload", "model", "--node", "gpu1", "--execute", "--yes"], {
    ok: false,
    action: "unload",
    node: "gpu1",
    workload: "model",
    reason: "LeasesActive",
    activeCount: 1,
  });

  expect(run.exitCode).toBe(1);
  expect(run.stderrText).toBe(
    "residency unload: LeasesActive (1 active lease; add --wait-seconds <1-60> to drain them first)\n",
  );
  expect(run.stdoutText).toBe("");
});

test("R3: unload refusal omits the wait hint after a drain wait was requested", async () => {
  const run = await runControl(
    ["unload", "model", "--node", "gpu1", "--wait-seconds", "5", "--execute", "--yes"],
    {
      ok: false,
      action: "unload",
      node: "gpu1",
      workload: "model",
      reason: "LeasesActive",
      activeCount: 3,
    },
  );

  expect(run.exitCode).toBe(1);
  expect(run.stderrText).toBe("residency unload: LeasesActive (3 active leases)\n");
  expect(run.stdoutText).toBe("");
  expect(run.mutate).toHaveBeenLastCalledWith({
    action: "unload",
    workload: "model",
    node: "gpu1",
    dryRun: false,
    confirm: true,
    drainTimeoutMs: 5000,
  });
});

test("R4: unload refusal counts active sessions without offering a drain wait", async () => {
  const run = await runControl(["unload", "model", "--node", "gpu1", "--execute", "--yes"], {
    ok: false,
    action: "unload",
    node: "gpu1",
    workload: "model",
    reason: "SessionsActive",
    activeCount: 2,
  });

  expect(run.exitCode).toBe(1);
  expect(run.stderrText).toBe("residency unload: SessionsActive (2 active sessions)\n");
  expect(run.stdoutText).toBe("");
});

test("G1: unload refusal without an active count keeps the plain reason", async () => {
  const run = await runControl(["unload", "model", "--node", "gpu1", "--execute", "--yes"], {
    ok: false,
    action: "unload",
    node: "gpu1",
    workload: "model",
    reason: "NodeBusy",
  });

  expect(run.exitCode).toBe(1);
  expect(run.stderrText).toBe("residency unload: NodeBusy\n");
  expect(run.stdoutText).toBe("");
});

test("G2: unload refusal with zero active leases keeps the plain reason", async () => {
  const run = await runControl(["unload", "model", "--node", "gpu1", "--execute", "--yes"], {
    ok: false,
    action: "unload",
    node: "gpu1",
    workload: "model",
    reason: "LeasesActive",
    activeCount: 0,
  });

  expect(run.exitCode).toBe(1);
  expect(run.stderrText).toBe("residency unload: LeasesActive\n");
  expect(run.stdoutText).toBe("");
});

test("G3: json unload refusal preserves the payload and writes nothing to stderr", async () => {
  const payload = {
    ok: false,
    action: "unload",
    node: "gpu1",
    workload: "model",
    reason: "LeasesActive",
    activeCount: 2,
  };
  const run = await runControl(
    ["unload", "model", "--node", "gpu1", "--execute", "--yes", "--json"],
    payload,
  );

  expect(run.exitCode).toBe(1);
  expect(JSON.parse(run.stdoutText)).toEqual(payload);
  expect(run.stderrText).toBe("");
});

test("G4: load preview success keeps the concise stdout rendering", async () => {
  const run = await runControl(["load", "model", "--node", "gpu1"], {
    ok: true,
    action: "load",
    node: "gpu1",
    workload: "model",
    outcome: "preview",
  });

  expect(run.exitCode).toBe(0);
  expect(run.stdoutText).toBe("residency load model on gpu1: preview\n");
  expect(run.stderrText).toBe("");
});

test("G5: unload refusal with a non-integer active count keeps the plain reason", async () => {
  const run = await runControl(["unload", "model", "--node", "gpu1", "--execute", "--yes"], {
    ok: false,
    action: "unload",
    node: "gpu1",
    workload: "model",
    reason: "LeasesActive",
    activeCount: 2.5,
  });

  expect(run.exitCode).toBe(1);
  expect(run.stderrText).toBe("residency unload: LeasesActive\n");
  expect(run.stdoutText).toBe("");
});

test("R5: unload refusal for a drain in progress appends the generic active count", async () => {
  const run = await runControl(["unload", "model", "--node", "gpu1", "--execute", "--yes"], {
    ok: false,
    action: "unload",
    node: "gpu1",
    workload: "model",
    reason: "DrainInProgress",
    activeCount: 4,
  });

  expect(run.exitCode).toBe(1);
  expect(run.stderrText).toBe("residency unload: DrainInProgress (4 active)\n");
  expect(run.stdoutText).toBe("");
});
