// Part of #284 (DF-11): residency plan text output carries the in-flight operation id and the planned step sequence.
import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  renderResidencyPlan,
  type ResidencyPlanView,
  runResidency,
} from "../src/commands/residency.js";
import { resetGlobals } from "../src/dispatcher.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const BUSY_PLAN = {
  ok: false,
  reason: "NodeBusy",
  detail: "an in-flight operation is already in progress",
  workloads: [],
  retryAfterMs: null,
  steps: [],
  dryRun: true,
  inFlightOperationId: "op-busy-1",
  storeAppliesToNode: true,
  servingNode: "gpu1",
  budget: { memoryGiB: 24, source: "noderun" },
  store: {
    path: "/tmp/rs/operations.sqlite",
    present: true,
    nonterminalCount: 1,
    nonterminal: [],
    scope: "serving-process",
  },
} as unknown as ResidencyPlanView;

const STEPS_PLAN = {
  ok: true,
  noop: false,
  node: "gpu1",
  from: "chat",
  to: "code",
  victims: ["chat-a"],
  replacements: ["code-b"],
  retained: [],
  protected: ["embed"],
  skipped: [],
  beforeGiB: 10,
  afterGiB: 12,
  peakGiB: 12,
  budgetGiB: 24,
  deadlineMs: 1_800_000_000_000,
  dryRun: true,
  inFlightOperationId: null,
  storeAppliesToNode: true,
  servingNode: "gpu1",
  budget: { memoryGiB: 24, source: "noderun" },
  store: { path: "/tmp/rs/operations.sqlite", present: false, scope: "serving-process" },
  steps: [
    { kind: "fence-admission" },
    { kind: "drain", workloads: ["chat-a"] },
    { kind: "persist-suppression", workloads: ["chat-a"] },
    { kind: "unload", workloads: ["chat-a"] },
    { kind: "verify-release", workloads: ["chat-a"], freedGiB: 10 },
    { kind: "reserve", workloads: ["code-b"], reservationGiB: 12 },
    { kind: "start", workloads: ["code-b"] },
    { kind: "verify-ready", workloads: ["code-b"] },
    { kind: "publish", profile: "code" },
    { kind: "complete" },
  ],
} as unknown as ResidencyPlanView;

type EditableStep = {
  kind: string;
  workloads?: string[];
  freedGiB?: number | undefined;
  reservationGiB?: number;
  profile?: string;
};

let tmp = "";
let savedConfig: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-plan-steps-inflight-"));
  savedConfig = process.env["LLAMACTL_CONFIG"];
  process.env["LLAMACTL_CONFIG"] = join(tmp, "config-missing");
  resetGlobals();
});

afterEach(() => {
  if (savedConfig === undefined) {
    Reflect.deleteProperty(process.env, "LLAMACTL_CONFIG");
  } else {
    process.env["LLAMACTL_CONFIG"] = savedConfig;
  }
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

function planWithoutInFlight(): ResidencyPlanView {
  const plan = { ...(BUSY_PLAN as unknown as Record<string, unknown>) };
  Reflect.deleteProperty(plan, "inFlightOperationId");
  return plan as unknown as ResidencyPlanView;
}

describe("residency plan in-flight operation and steps", () => {
  test("renders the in-flight operation before the refusal result", () => {
    const output = renderResidencyPlan({ node: "gpu1", to: "code", from: null }, BUSY_PLAN);

    expect(output).toMatch(/^InFlight:\s+op-busy-1$/m);
    expect(output.indexOf("InFlight:")).toBeLessThan(
      output.indexOf("Result:       refused (NodeBusy)"),
    );
    expect(output).toContain("Detail:       an in-flight operation is already in progress");
  });

  test("renders the planned step sequence", () => {
    const output = renderResidencyPlan({ node: "gpu1", to: "code", from: "chat" }, STEPS_PLAN);
    const expected =
      "Peak:         12.0 GiB\n" +
      "Steps:\n" +
      "  1. fence-admission\n" +
      "  2. drain chat-a\n" +
      "  3. persist-suppression chat-a\n" +
      "  4. unload chat-a\n" +
      "  5. verify-release chat-a (frees 10.0 GiB)\n" +
      "  6. reserve code-b (reserves 12.0 GiB)\n" +
      "  7. start code-b\n" +
      "  8. verify-ready code-b\n" +
      "  9. publish -> code\n" +
      "  10. complete\n";

    expect(output).toContain(expected);
  });

  test("carries the in-flight operation id through the CLI text output", async () => {
    const { result, stdout, stderr } = await withCapturedIo(() =>
      runResidency(["plan", "--node", "gpu1", "--to", "code"], {
        getNodeClientByName: () =>
          ({
            residencyPlan: { query: () => Promise.resolve(BUSY_PLAN) },
          }) as unknown as NodeClient,
      }),
    );

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toMatch(/^InFlight:\s+op-busy-1$/m);
  });

  test("omits the in-flight line for null empty or missing operation ids", () => {
    const busy = BUSY_PLAN as unknown as Record<string, unknown>;
    const plans = [
      { ...busy, inFlightOperationId: null },
      { ...busy, inFlightOperationId: "" },
      planWithoutInFlight(),
    ];

    for (const plan of plans) {
      const output = renderResidencyPlan(
        { node: "gpu1", to: "code", from: null },
        plan as unknown as ResidencyPlanView,
      );
      expect(output).not.toContain("InFlight:");
    }
  });

  test("omits the steps block for a noop plan with no steps", () => {
    const plan = {
      ...(STEPS_PLAN as unknown as Record<string, unknown>),
      noop: true,
      steps: [],
    } as unknown as ResidencyPlanView;
    const output = renderResidencyPlan({ node: "gpu1", to: "code", from: "chat" }, plan);

    expect(output).not.toContain("Steps:");
  });

  test("omits the steps block for a busy refusal", () => {
    const output = renderResidencyPlan({ node: "gpu1", to: "code", from: null }, BUSY_PLAN);

    expect(output).not.toContain("Steps:");
  });

  test("keeps the in-flight operation id in JSON output", async () => {
    const { result, stdout, stderr } = await withCapturedIo(() =>
      runResidency(["plan", "--node", "gpu1", "--to", "code", "--json"], {
        getNodeClientByName: () =>
          ({
            residencyPlan: { query: () => Promise.resolve(BUSY_PLAN) },
          }) as unknown as NodeClient,
      }),
    );
    const parsed = JSON.parse(stdout) as { inFlightOperationId?: unknown };

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(parsed.inFlightOperationId).toBe("op-busy-1");
  });

  test("omits missing step quantities without rendering invalid numbers", () => {
    const sourceSteps = (STEPS_PLAN as unknown as { steps: readonly EditableStep[] }).steps;
    const editableSteps = sourceSteps.map((step) => ({ ...step }));
    for (const step of editableSteps) {
      if (step.kind === "verify-release") {
        step.freedGiB = undefined;
      }
      if (step.kind === "reserve") {
        Reflect.deleteProperty(step, "reservationGiB");
      }
    }
    const plan = {
      ...(STEPS_PLAN as unknown as Record<string, unknown>),
      steps: editableSteps,
    } as unknown as ResidencyPlanView;
    const output = renderResidencyPlan({ node: "gpu1", to: "code", from: "chat" }, plan);

    expect(output).not.toContain("(frees");
    expect(output).not.toContain("(reserves");
    expect(output).not.toContain("undefined");
    expect(output).not.toContain("NaN");
  });
});
