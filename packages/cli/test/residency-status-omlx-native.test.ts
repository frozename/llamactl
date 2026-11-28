// Part of #284 (DF-11): native/process mode lines rendered by `llamactl residency status`.
import { describe, expect, test } from "bun:test";

import * as residencyMod from "../src/commands/residency.js";

const BASE_STATUS = {
  node: "gpu1",
  nodeRun: { present: false },
  policy: { present: false },
  budget: { memoryGiB: 24, source: "computed" },
  store: { path: "/tmp/rs/operations.sqlite", present: false, scope: "serving-process" },
  leases: { status: "unavailable", scope: "serving-process" },
};

function render(payload: unknown): string {
  return residencyMod.renderResidencyStatus(
    payload as Parameters<typeof residencyMod.renderResidencyStatus>[0],
    1_000_000,
  );
}

function lineIndex(rows: string[], prefix: string): number {
  return rows.findIndex((line) => line.startsWith(prefix));
}

describe("llamactl residency status oMLX native lines (#284)", () => {
  test("ON1: native, process-fallback, and unknown modes render directly after Lifecycle and before Idle evict", () => {
    const out = render({
      ...BASE_STATUS,
      lifecycle: {
        status: "available",
        scope: "serving-process",
        workloads: [{ model: "omlx-a", state: "Ready", group: null, version: 3 }],
        exclusiveViolations: [],
      },
      idleEviction: {
        status: "available",
        scope: "serving-process",
        advisory: true,
        idleEvictSeconds: 60,
        workloads: [],
      },
      omlxNative: {
        scope: "serving-process",
        workloads: [
          {
            workload: "omlx-a",
            endpoint: "127.0.0.1:8080",
            mode: "native",
            reason: null,
            httpStatus: 200,
          },
          {
            workload: "omlx-b",
            endpoint: "127.0.0.1:8081",
            mode: "process-fallback",
            reason: "NativeStatusUnsupported",
            httpStatus: 404,
          },
          {
            workload: "omlx-c",
            endpoint: "10.0.0.2:9000",
            mode: "unknown",
            reason: "NotServingNode",
            httpStatus: null,
          },
          {
            workload: "omlx-d",
            endpoint: "10.0.0.3:9000",
            mode: "unknown",
            reason: "Unauthorized",
            httpStatus: 401,
          },
        ],
      },
    });
    const rows = out.split("\n");
    const nativeIndex = lineIndex(rows, "Native:");

    expect(nativeIndex).toBeGreaterThanOrEqual(0);
    expect(rows.slice(nativeIndex, nativeIndex + 5)).toEqual([
      "Native:     4 oMLX host(s) (scope: serving-process)",
      "  omlx-a  127.0.0.1:8080  native",
      "  omlx-b  127.0.0.1:8081  process-fallback (NativeStatusUnsupported, HTTP 404)",
      "  omlx-c  10.0.0.2:9000  unknown (NotServingNode)",
      "  omlx-d  10.0.0.3:9000  unknown (Unauthorized, HTTP 401)",
    ]);
    const lifecycleIndex = lineIndex(rows, "Lifecycle:");
    expect(lifecycleIndex).toBeGreaterThan(lineIndex(rows, "Store:"));
    expect(rows.slice(lifecycleIndex, nativeIndex)).toEqual([
      "Lifecycle:  1 workload(s) (scope: serving-process)",
      "  omlx-a  Ready  group -  version 3",
      "Exclusive:  no violations",
    ]);
    const idleIndex = lineIndex(rows, "Idle evict:");
    expect(idleIndex).toBe(nativeIndex + 5);
    expect(rows[idleIndex]).toBe(
      "Idle evict: window 60s, 0 ready workload(s) (advisory; scope: serving-process)",
    );
    expect(nativeIndex).toBeLessThan(lineIndex(rows, "Leases:"));
  });

  test("ON2: workload rows keep payload order without re-sorting", () => {
    const out = render({
      ...BASE_STATUS,
      omlxNative: {
        scope: "serving-process",
        workloads: [
          {
            workload: "z-host",
            endpoint: "127.0.0.1:8080",
            mode: "native",
            reason: null,
            httpStatus: 200,
          },
          {
            workload: "a-host",
            endpoint: "127.0.0.1:8081",
            mode: "native",
            reason: null,
            httpStatus: 200,
          },
        ],
      },
    });
    const rows = out.split("\n");
    const zIndex = rows.indexOf("  z-host  127.0.0.1:8080  native");
    const aIndex = rows.indexOf("  a-host  127.0.0.1:8081  native");

    expect(zIndex).toBeGreaterThanOrEqual(0);
    expect(aIndex).toBeGreaterThanOrEqual(0);
    expect(zIndex).toBeLessThan(aIndex);
  });

  test("ON3: absent or empty omlxNative adds no Native line or other noise", () => {
    const base = render(BASE_STATUS);

    const empty = render({
      ...BASE_STATUS,
      omlxNative: { scope: "serving-process", workloads: [] },
    });

    expect(base.split("\n").some((line) => line.startsWith("Native:"))).toBe(false);
    expect(empty).toBe(base);
  });
});
