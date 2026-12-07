// Part of #284 (DF-11)

import { describe, expect, test } from "bun:test";

import type { WorkloadResidencyStatus } from "../../src/console/workloads-scope";

import * as scope from "../../src/console/workloads-scope";

const notice = (scope as Record<string, unknown>)["residencyUnavailableNotice"];

type NoticeOutcome =
  | { kind: "pending" }
  | { kind: "error" }
  | { kind: "success"; data: WorkloadResidencyStatus | null | undefined };
type NoticeFunction = (outcome: NoticeOutcome, node: string) => string | null;

type Lifecycle = NonNullable<WorkloadResidencyStatus["lifecycle"]>;
type LifecycleRow = Extract<Lifecycle, { status: "available" }>["workloads"][number];
type OmlxNative = NonNullable<WorkloadResidencyStatus["omlxNative"]>;
type Managed = NonNullable<WorkloadResidencyStatus["managed"]>;

const NODE = "local";
const UPDATED_AT_MS = 1_753_900_000_000;

const ERROR_NOTICE = "Residency status unavailable: the node did not answer the status request";
const EMPTY_NOTICE = "Residency status unavailable: the node returned no displayable status";
const OTHER_NODE_NOTICE = "Residency status unavailable: the status answered for another node";
const LIFECYCLE_NOTICE = "Residency lifecycle unavailable on this node; workload rows show Unknown";

function lifecycleRow(model: string): LifecycleRow {
  return {
    model,
    group: null,
    state: "ready",
    occupying: true,
    version: 1,
    updatedAtMs: UPDATED_AT_MS,
  };
}

function lifecycleSection(rows: readonly LifecycleRow[]): Lifecycle {
  return {
    status: "available",
    scope: "serving-process",
    workloads: [...rows],
    exclusiveViolations: [],
  };
}

function omlxNativeSection(): OmlxNative {
  return {
    scope: "serving-process",
    workloads: [
      {
        workload: "omlx",
        endpoint: "http://127.0.0.1:8088",
        mode: "native",
        reason: null,
        httpStatus: 200,
      },
    ],
  };
}

function managedSection(): Managed {
  return {
    ownerNodeId: NODE,
    ledger: "available",
    profile: { kind: "selected", profile: "interactive" },
    budgetGiB: 24,
    claims: [],
    execution: null,
  };
}

interface FixtureInput {
  node?: string;
  lifecycle?: Lifecycle;
  omlxNative?: OmlxNative;
  managed?: Managed;
}

function statusFixture(input: FixtureInput): WorkloadResidencyStatus {
  return {
    node: input.node ?? NODE,
    ...(input.lifecycle !== undefined ? { lifecycle: input.lifecycle } : {}),
    ...(input.omlxNative !== undefined ? { omlxNative: input.omlxNative } : {}),
    ...(input.managed !== undefined ? { managed: input.managed } : {}),
  };
}

function noticeText(outcome: NoticeOutcome, node = NODE): string | null {
  expect(typeof notice).toBe("function");
  const typed = notice as NoticeFunction;
  return typed(outcome, node);
}

describe("console residency unavailable notice (#284 DF-11)", () => {
  test("case a: a pending status request renders no notice", () => {
    expect(noticeText({ kind: "pending" })).toBeNull();
  });

  test("case b: an errored status request uses the node-did-not-answer wording", () => {
    expect(noticeText({ kind: "error" })).toBe(ERROR_NOTICE);
  });

  test("case c: successful null and undefined payloads use the no-displayable-status wording", () => {
    expect(noticeText({ kind: "success", data: null })).toBe(EMPTY_NOTICE);
    expect(noticeText({ kind: "success", data: undefined })).toBe(EMPTY_NOTICE);
  });

  test("case d: a payload for another node uses the wrong-node wording", () => {
    const status = statusFixture({
      node: "remote1",
      lifecycle: lifecycleSection([lifecycleRow("qwen")]),
    });
    expect(noticeText({ kind: "success", data: status })).toBe(OTHER_NODE_NOTICE);
  });

  test("case e: an unavailable lifecycle section uses the lifecycle wording", () => {
    const status = statusFixture({
      lifecycle: {
        status: "unavailable",
        scope: "serving-process",
        reason: "StoreUnreadable",
      },
    });
    expect(noticeText({ kind: "success", data: status })).toBe(LIFECYCLE_NOTICE);
  });

  test("case f: healthy or independently displayable sections render no notice", () => {
    expect(
      noticeText({
        kind: "success",
        data: statusFixture({ lifecycle: lifecycleSection([lifecycleRow("qwen")]) }),
      }),
    ).toBeNull();
    expect(
      noticeText({
        kind: "success",
        data: statusFixture({ omlxNative: omlxNativeSection() }),
      }),
    ).toBeNull();
    expect(
      noticeText({
        kind: "success",
        data: statusFixture({ managed: managedSection() }),
      }),
    ).toBeNull();
  });

  test("case g: the error wording cannot echo a socket or filesystem path", () => {
    const text = noticeText({ kind: "error" });
    expect(text).toBe(ERROR_NOTICE);
    expect(text).not.toContain("/");
    expect(text).not.toContain("ECONNREFUSED");
  });
});
