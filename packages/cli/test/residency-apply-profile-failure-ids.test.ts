// #284 (DF-11): RED pins for operation ids in apply-profile failure text.
import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type ResidencyDeps, runResidency } from "../src/commands/residency.js";
import { resetGlobals } from "../src/dispatcher.js";

const P = {
  ok: false,
  node: "local",
  from: "chat",
  to: "code",
  steps: [],
  deferred: [],
};

const DRY_ARGV = ["apply-profile", "--node", "local", "--to", "code", "--from", "chat"];
const WET_ARGV = [...DRY_ARGV, "--execute", "--yes"];

beforeEach(() => {
  resetGlobals();
});

afterEach(() => {
  resetGlobals();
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

function fakeDeps(result: unknown): ResidencyDeps & { inputs: unknown[] } {
  const inputs: unknown[] = [];
  return {
    inputs,
    getNodeClientByName: () =>
      ({
        residencyApplyProfile: {
          mutate: (input: unknown) => {
            inputs.push(input);
            return Promise.resolve(result);
          },
        },
      }) as unknown as NodeClient,
  };
}

function applyProfilePayload(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...P, ...overrides };
}

function nodeBusyPayload(): Record<string, unknown> {
  return applyProfilePayload({
    dryRun: true,
    outcome: "refused",
    refusal: {
      reason: "NodeBusy",
      detail: "an in-flight operation is already in progress",
    },
    inFlightOperationId: "op-inflight-1",
  });
}

async function runApplyProfile(
  payload: Record<string, unknown>,
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string; inputs: unknown[] }> {
  const deps = fakeDeps(payload);
  const { result: code, stdout, stderr } = await withCapturedIo(() => runResidency(argv, deps));
  return { code, stdout, stderr, inputs: deps.inputs };
}

describe("#284 apply-profile failure operation ids", () => {
  test("F1: NodeBusy planner refusal names the in-flight operation", async () => {
    const { code, stdout, stderr } = await runApplyProfile(nodeBusyPayload(), DRY_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "residency apply-profile: NodeBusy: an in-flight operation is already in progress; in flight: op-inflight-1\n",
    );
  });

  test("F2: MinResidency refusal prints workloads, retry and in-flight operation", async () => {
    const payload = applyProfilePayload({
      dryRun: true,
      outcome: "refused",
      refusal: {
        reason: "MinResidency",
        detail: "1 victim(s) have not met minimum residency",
        workloads: ["chat-a"],
        retryAfterMs: 90_000,
      },
      inFlightOperationId: "op-x",
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, DRY_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "residency apply-profile: MinResidency: 1 victim(s) have not met minimum residency; workloads: chat-a; retry in 1m 30s; in flight: op-x\n",
    );
  });

  test("F3: executor Busy names the operation when the detail lacks the id", async () => {
    const payload = applyProfilePayload({
      dryRun: false,
      outcome: "busy",
      busy: { reason: "Busy", node: "local", operationId: "op-busy-2", detail: "x" },
      refusal: { reason: "Busy", detail: "x" },
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, WET_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency apply-profile: Busy: x; in flight: op-busy-2\n");
  });

  test("F4: Busy does not duplicate an operation id already named in the detail", async () => {
    const detail = "profile switch already in flight on node local: operation op-busy-2";
    const payload = applyProfilePayload({
      dryRun: false,
      outcome: "busy",
      busy: { reason: "Busy", node: "local", operationId: "op-busy-2", detail },
      refusal: { reason: "Busy", detail },
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, WET_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`residency apply-profile: Busy: ${detail}\n`);
  });

  test("F5: a failed wet switch keeps its operation id", async () => {
    const payload = applyProfilePayload({
      dryRun: false,
      outcome: "failed",
      operationId: "op-wet-3",
      steps: [
        { action: "fence", workload: "v-a", status: "failed", detail: "SessionsActive: s1" },
        { action: "drain", workload: "v-a", status: "not-run" },
      ],
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, WET_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "residency apply-profile: failed: fence v-a: SessionsActive: s1; operation: op-wet-3\n",
    );
  });

  test("F6: a cancelled wet switch prints its operation id without an empty detail", async () => {
    const payload = applyProfilePayload({
      dryRun: false,
      outcome: "cancelled",
      operationId: "op-cancel-4",
      steps: [
        { action: "stop", workload: "chat-a", status: "succeeded" },
        { action: "start", workload: "code-b", status: "not-run" },
      ],
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, WET_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency apply-profile: cancelled; operation: op-cancel-4\n");
  });

  test("F7: a refusal with an operation id prints that id", async () => {
    const payload = applyProfilePayload({
      dryRun: false,
      outcome: "failed",
      operationId: "op-5",
      refusal: { reason: "ControllerActive", detail: "x" },
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, WET_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency apply-profile: ControllerActive: x; operation: op-5\n");
  });

  test("F8: empty or null operation ids add nothing", async () => {
    const payload = applyProfilePayload({
      dryRun: true,
      outcome: "refused",
      refusal: { reason: "Cooldown", detail: "x" },
      operationId: null,
      inFlightOperationId: "",
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, DRY_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency apply-profile: Cooldown: x\n");
  });

  test("F10: empty-string operation and in-flight ids add nothing", async () => {
    const payload = applyProfilePayload({
      dryRun: false,
      outcome: "failed",
      refusal: { reason: "ControllerActive", detail: "x" },
      operationId: "",
      inFlightOperationId: "",
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, WET_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).not.toContain("; operation:");
    expect(stderr).not.toContain("; in flight:");
    expect(stderr).toBe("residency apply-profile: ControllerActive: x\n");
  });

  test("F11: a refusal with an empty detail omits the dangling separator", async () => {
    const payload = applyProfilePayload({
      dryRun: true,
      outcome: "refused",
      refusal: { reason: "Cooldown", detail: "" },
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, DRY_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency apply-profile: Cooldown\n");
  });

  test("F12: operation id is printed before the in-flight id", async () => {
    const payload = applyProfilePayload({
      dryRun: false,
      outcome: "failed",
      operationId: "op-own-6",
      inFlightOperationId: "op-other-7",
      refusal: { reason: "NodeBusy", detail: "x" },
    });

    const { code, stdout, stderr } = await runApplyProfile(payload, WET_ARGV);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "residency apply-profile: NodeBusy: x; operation: op-own-6; in flight: op-other-7\n",
    );
  });

  test("F9: --json output is unchanged by failure-id text rendering", async () => {
    const payload = nodeBusyPayload();

    const { code, stdout, stderr } = await runApplyProfile(payload, [...DRY_ARGV, "--json"]);

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toEqual(payload);
    expect(stderr).toBe("");
  });
});
