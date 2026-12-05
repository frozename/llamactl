// Part of #284 RED — console wording for the oMLX native/process mode.
// The export is absent on the base commit, so each case first pins the
// namespace export with a typeof assertion and fails there by assertion,
// never by an import error.

import { describe, expect, test } from "bun:test";

import type { WorkloadResidencyStatus } from "../../src/console/workloads-scope";

import * as scopeModule from "../../src/console/workloads-scope";

const scope = scopeModule as typeof scopeModule & {
  workloadEngineModeOf?: (
    status: WorkloadResidencyStatus | undefined,
    workload: string,
  ) => string | null;
};

type OmlxNative = NonNullable<WorkloadResidencyStatus["omlxNative"]>;
type OmlxRow = OmlxNative["workloads"][number];
type OmlxRowExtras = Partial<Pick<OmlxRow, "modelState" | "servingState">>;

function omlxRow(workload: string, mode: OmlxRow["mode"], extras: OmlxRowExtras = {}): OmlxRow {
  return {
    workload,
    endpoint: "127.0.0.1:8080",
    mode,
    reason: null,
    httpStatus: null,
    ...(extras.modelState === undefined ? {} : { modelState: extras.modelState }),
    ...(extras.servingState === undefined ? {} : { servingState: extras.servingState }),
  };
}

function statusWithRows(workloads: readonly OmlxRow[]): WorkloadResidencyStatus {
  return {
    node: "local",
    omlxNative: { scope: "serving-process", workloads: [...workloads] },
  };
}

function engineModeOf(
  status: WorkloadResidencyStatus | undefined,
  workload: string,
): string | null {
  expect(typeof scope.workloadEngineModeOf).toBe("function");
  return scope.workloadEngineModeOf(status, workload);
}

describe("workloadEngineModeOf (#284)", () => {
  test("EM1: native oMLX residency renders exact native wording", () => {
    const status = statusWithRows([omlxRow("omlx", "native")]);

    expect(engineModeOf(status, "omlx")).toBe("Native mode");
  });

  test("EM2: declared process fallback renders exact whole-process wording", () => {
    const status = statusWithRows([omlxRow("omlx", "process-fallback")]);

    expect(engineModeOf(status, "omlx")).toBe("Whole-process mode");
  });

  test("EM3: unknown mode renders exact unknown wording independent of inventory state", () => {
    expect(engineModeOf(statusWithRows([omlxRow("omlx", "unknown")]), "omlx")).toBe(
      "Native/process mode unknown",
    );
    expect(
      engineModeOf(statusWithRows([omlxRow("omlx", "unknown", { modelState: "unknown" })]), "omlx"),
    ).toBe("Native/process mode unknown");
    expect(
      engineModeOf(statusWithRows([omlxRow("omlx", "unknown", { modelState: "loaded" })]), "omlx"),
    ).toBe("Native/process mode unknown");
  });

  test("EM4: engine rows match the workload name exactly, never by prefix", () => {
    const prefixedOnly = statusWithRows([omlxRow("omlx-2", "unknown")]);
    expect(engineModeOf(prefixedOnly, "omlx")).toBeNull();

    const adjacent = statusWithRows([omlxRow("omlx-2", "unknown"), omlxRow("omlx", "native")]);
    expect(engineModeOf(adjacent, "omlx")).toBe("Native mode");
  });

  test("EM5: missing status, section or rows renders no engine mode", () => {
    expect(engineModeOf(undefined, "omlx")).toBeNull();
    expect(engineModeOf({ node: "local" }, "omlx")).toBeNull();
    expect(engineModeOf(statusWithRows([]), "omlx")).toBeNull();
  });
});
