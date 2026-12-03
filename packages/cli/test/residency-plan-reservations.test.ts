// Part of #284 (DF-11): residency plan text output lists the store's pending reservations and the switch deadline.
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

const DEADLINE_MS = 1_800_000_000_000;

const STORE_TWO_ROWS = {
  path: "/tmp/rs/operations.sqlite",
  present: true,
  nonterminalCount: 2,
  nonterminal: [
    {
      operationId: "op-1",
      model: "code-b",
      phase: "reserving",
      targetState: "ready",
      reservationGiB: 12,
    },
    {
      operationId: "op-2",
      model: "chat-a",
      phase: "draining",
      targetState: "downloaded",
      reservationGiB: 0,
    },
  ],
  scope: "serving-process",
};

const BUSY_PLAN = {
  ok: false,
  reason: "NodeBusy",
  detail: "an in-flight operation is already in progress",
  workloads: [],
  retryAfterMs: null,
  steps: [],
  dryRun: true,
  inFlightOperationId: "op-1",
  storeAppliesToNode: true,
  servingNode: "gpu1",
  budget: { memoryGiB: 24, source: "noderun" },
  store: STORE_TWO_ROWS,
  deadlineMs: DEADLINE_MS,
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
  deadlineMs: DEADLINE_MS,
  dryRun: true,
  inFlightOperationId: null,
  storeAppliesToNode: true,
  servingNode: "gpu1",
  budget: { memoryGiB: 24, source: "noderun" },
  store: STORE_TWO_ROWS,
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

let tmp = "";
let savedConfig: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-plan-reservations-"));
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

function planRecord(plan: ResidencyPlanView): Record<string, unknown> {
  return { ...(plan as unknown as Record<string, unknown>) };
}

function asPlan(record: Record<string, unknown>): ResidencyPlanView {
  return record as unknown as ResidencyPlanView;
}

function renderStepsPlan(plan: ResidencyPlanView): string {
  return renderResidencyPlan({ node: "gpu1", to: "code", from: "chat" }, plan);
}

function residencyClient(plan: ResidencyPlanView): NodeClient {
  return {
    residencyPlan: { query: () => Promise.resolve(plan) },
  } as unknown as NodeClient;
}

describe("residency plan reservations and deadline", () => {
  test("RV1: lists pending reservations before a NodeBusy refusal result", () => {
    const output = renderResidencyPlan({ node: "gpu1", to: "code", from: null }, BUSY_PLAN);
    const expected =
      "Reservations: 2 pending\n" +
      "  op-1  code-b  reserving -> ready  12.0 GiB\n" +
      "  op-2  chat-a  draining -> downloaded  0.0 GiB\n";

    expect(output).toContain(expected);
    expect(output.indexOf("Reservations:")).toBeLessThan(output.indexOf("Result:"));
  });

  test("RV2: renders an empty readable store as no reservations", () => {
    const plan = asPlan({
      ...planRecord(STEPS_PLAN),
      store: { ...STORE_TWO_ROWS, nonterminalCount: 0, nonterminal: [] },
    });
    const output = renderStepsPlan(plan);

    expect(output).toMatch(/^Reservations: none$/m);
  });

  test("RV3: renders an absent store as no reservations", () => {
    const plan = asPlan({
      ...planRecord(STEPS_PLAN),
      store: {
        path: "/tmp/rs/operations.sqlite",
        present: false,
        scope: "serving-process",
      },
    });
    const output = renderStepsPlan(plan);

    expect(output).toMatch(/^Reservations: none \(no residency store\)$/m);
  });

  test("RV4: renders an unknown reservation size without invalid numbers", () => {
    const plan = asPlan({
      ...planRecord(STEPS_PLAN),
      store: {
        ...STORE_TWO_ROWS,
        nonterminalCount: 1,
        nonterminal: [
          {
            operationId: "op-null",
            model: "chat-a",
            phase: "reserving",
            targetState: "ready",
            reservationGiB: null,
          },
        ],
      },
    });
    const output = renderStepsPlan(plan);

    expect(output).toContain("\n  op-null  chat-a  reserving -> ready  unknown GiB\n");
    expect(output).not.toContain("NaN");
    expect(output).not.toContain("null GiB");
  });

  test("RV5: renders the switch deadline after the planned steps", () => {
    const output = renderStepsPlan(STEPS_PLAN);
    const deadlineLine = `Deadline:     ${new Date(DEADLINE_MS).toISOString()}\n`;
    const completeStep = "  10. complete\n";

    expect(output).toContain(deadlineLine);
    expect(output).toContain("Peak:         12.0 GiB\nSteps:\n");
    expect(output.indexOf(deadlineLine)).toBeGreaterThan(output.indexOf(completeStep));
  });

  test("RV6: renders reservations and deadline through the CLI text output", async () => {
    const { result, stdout, stderr } = await withCapturedIo(() =>
      runResidency(["plan", "--node", "gpu1", "--to", "code"], {
        getNodeClientByName: () => residencyClient(STEPS_PLAN),
      }),
    );

    const reservations =
      "Reservations: 2 pending\n" +
      "  op-1  code-b  reserving -> ready  12.0 GiB\n" +
      "  op-2  chat-a  draining -> downloaded  0.0 GiB\n";

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(reservations);
    expect(stdout).toContain(`Deadline:     ${new Date(DEADLINE_MS).toISOString()}\n`);
  });

  test("RP1: omits reservations when the store does not apply to the node", () => {
    const plan = asPlan({ ...planRecord(STEPS_PLAN), storeAppliesToNode: false });
    const output = renderStepsPlan(plan);

    expect(output).not.toContain("Reservations:");
    expect(output).not.toContain("op-1");
    expect(output).not.toContain("op-2");
    expect(output).toContain("was not observed by this serving process");
  });

  test("RP2: omits reservations when the store is unreadable", () => {
    const plan = asPlan({
      ...planRecord(BUSY_PLAN),
      reason: "StoreUnreadable",
      detail: "the residency store could not be read",
      inFlightOperationId: null,
      store: {
        path: "/tmp/rs/operations.sqlite",
        present: true,
        error: "locked",
        scope: "serving-process",
      },
    });
    const output = renderResidencyPlan({ node: "gpu1", to: "code", from: null }, plan);

    expect(output).not.toContain("Reservations:");
  });

  test("RP3: omits reservations when an older agent omits the store", () => {
    const record = planRecord(STEPS_PLAN);
    Reflect.deleteProperty(record, "store");
    const output = renderStepsPlan(asPlan(record));

    expect(output).not.toContain("Reservations:");
  });

  test("RP4: omits the deadline for noop plans and invalid deadlines", () => {
    const noopPlan = asPlan({
      ...planRecord(STEPS_PLAN),
      noop: true,
      steps: [],
      deadlineMs: Date.now(),
    });
    const invalidDeadlinePlan = asPlan({
      ...planRecord(STEPS_PLAN),
      deadlineMs: Number.NaN,
    });

    expect(renderStepsPlan(noopPlan)).not.toContain("Deadline:");
    expect(renderStepsPlan(invalidDeadlinePlan)).not.toContain("Deadline:");
  });

  test("RP5: omits the deadline for a refused plan", () => {
    const output = renderResidencyPlan({ node: "gpu1", to: "code", from: null }, BUSY_PLAN);

    expect(output).not.toContain("Deadline:");
  });

  test("RP6: keeps the JSON plan output unchanged", async () => {
    const { result, stdout, stderr } = await withCapturedIo(() =>
      runResidency(["plan", "--node", "gpu1", "--to", "code", "--json"], {
        getNodeClientByName: () => residencyClient(STEPS_PLAN),
      }),
    );

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual(STEPS_PLAN);
  });
});
