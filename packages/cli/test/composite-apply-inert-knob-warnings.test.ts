import type { NodeClient } from "@llamactl/remote";

import { noderunSchema } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import { runComposite } from "../src/commands/composite.js";
import {
  __resetTestSeams,
  __setTestSeams,
  EMPTY_GLOBALS,
  resetGlobals,
  setGlobals,
} from "../src/dispatcher.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

// RED coverage for #519: composite apply must surface local inert NodeRun
// residency knobs before dispatch without changing stdout or the exit code.

const WARNING_PREFIX = "composite apply: warning: ";
const MUTATE_SENTINEL = "__MUTATE_CALLED__";

let runtimeDir = "";
let compositesDir = "";
let workloadsDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-composite-inert-knob-"));
  compositesDir = join(runtimeDir, "composites");
  workloadsDir = join(runtimeDir, "workloads");
  mkdirSync(workloadsDir, { recursive: true });
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LLAMACTL_COMPOSITES_DIR: compositesDir,
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
  });
  setGlobals(EMPTY_GLOBALS);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  resetGlobals();
  __resetTestSeams();
  rmSync(runtimeDir, { recursive: true, force: true });
});

async function capture(fn: () => Promise<number>): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Preserve existing CLI/test semantics while clearing strict lint debt.
  const origOut = process.stdout.write;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Preserve existing CLI/test semantics while clearing strict lint debt.
  const origErr = process.stderr.write;
  let stdout = "";
  let stderr = "";

  process.stdout.write = (chunk: unknown): true => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };

  process.stderr.write = (chunk: unknown): true => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  try {
    const code = await fn();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

type WorkloadFixture = {
  node: string;
  enabled?: boolean;
  gateway?: boolean;
  target: { kind: "rel"; value: string };
};

function workload(
  node: string,
  overrides: { enabled?: boolean; gateway?: boolean } = {},
): WorkloadFixture {
  return {
    node,
    target: { kind: "rel", value: "org/m.gguf" },
    ...(overrides.enabled !== undefined ? { enabled: overrides.enabled } : {}),
    ...(overrides.gateway !== undefined ? { gateway: overrides.gateway } : {}),
  };
}

function writeComposite(fileName: string, workloads: WorkloadFixture[]): string {
  const path = join(runtimeDir, fileName);
  writeFileSync(
    path,
    stringifyYaml({
      apiVersion: "llamactl/v1",
      kind: "Composite",
      metadata: { name: "knob-scope" },
      spec: {
        services: [],
        workloads,
        ragNodes: [],
        gateways: [],
        dependencies: [],
        onFailure: "rollback",
      },
    }),
    "utf8",
  );
  return path;
}

type NodeRunKnobs = {
  budget?: { memoryGiB: number };
  residency?: { safetyMarginRatio?: number; minResidencySeconds?: number };
};

function writeNodeRun(name: string, node: string, knobs: NodeRunKnobs): void {
  writeFileSync(
    join(workloadsDir, `${name}.yaml`),
    stringifyYaml({
      apiVersion: "llamactl/v1",
      kind: "NodeRun",
      metadata: { name },
      spec: {
        node,
        ...(knobs.budget !== undefined ? { budget: knobs.budget } : {}),
        ...(knobs.residency !== undefined ? { residency: knobs.residency } : {}),
      },
    }),
    "utf8",
  );
}

function resetWorkloadsDir(): void {
  rmSync(workloadsDir, { recursive: true, force: true });
  mkdirSync(workloadsDir, { recursive: true });
}

function inert(name: string, gib: number, r: number): string {
  return (
    WARNING_PREFIX +
    (noderunSchema.nodeRunInertKnobWarnings({
      metadata: { name },
      spec: {
        budget: { memoryGiB: gib },
        residency: { safetyMarginRatio: r },
      },
    })[0] ?? "")
  );
}

function installCompositeApplyFake(mode: "ok" | "reject" = "ok"): void {
  const fake = {
    compositeApply: {
      mutate: (): Promise<unknown> => {
        process.stderr.write("__MUTATE_CALLED__\n");
        if (mode === "reject") return Promise.reject(new Error("boom"));
        return Promise.resolve({
          dryRun: false,
          ok: true,
          status: { phase: "Ready" },
          rolledBack: false,
          componentResults: [],
        });
      },
    },
  };
  __setTestSeams({ nodeClient: fake as unknown as NodeClient });
}

describe("composite apply NodeRun inert-knob warnings (#519)", () => {
  test("I1: dry-run warns once while stdout stays unchanged without the inert knob", async () => {
    expect(inert("x", 1, 0.5)).not.toBe(WARNING_PREFIX);
    writeNodeRun("gpu1", "gpu1", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    const path = writeComposite("composite.yaml", [workload("gpu1")]);

    const result = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("dry-run composite/");
    const warning = inert("gpu1", 8, 0.6);
    const firstWarningIndex = result.stderr.indexOf(warning);
    expect(firstWarningIndex).toBeGreaterThanOrEqual(0);
    expect(result.stderr.indexOf(warning, firstWarningIndex + 1)).toBe(-1);

    resetWorkloadsDir();
    writeNodeRun("gpu1", "gpu1", { budget: { memoryGiB: 8 } });
    const control = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));

    expect(control.code).toBe(0);
    expect(control.stdout).toBe(result.stdout);
  });

  test("I2: wet-run inert warnings are emitted before the compositeApply mutation", async () => {
    writeNodeRun("gpu1", "gpu1", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    const path = writeComposite("composite.yaml", [workload("gpu1")]);
    installCompositeApplyFake("ok");

    const result = await capture(() => runComposite(["apply", "-f", path]));

    const warningIndex = result.stderr.indexOf(inert("gpu1", 8, 0.6));
    const mutateIndex = result.stderr.indexOf(MUTATE_SENTINEL);
    expect(warningIndex).toBeGreaterThanOrEqual(0);
    expect(mutateIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeLessThan(mutateIndex);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("composite phase: Ready");
  });

  test("I3: inert warnings are emitted before a mutation failure", async () => {
    writeNodeRun("gpu1", "gpu1", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    const path = writeComposite("composite.yaml", [workload("gpu1")]);
    installCompositeApplyFake("reject");

    const result = await capture(() => runComposite(["apply", "-f", path]));

    const warningIndex = result.stderr.indexOf(inert("gpu1", 8, 0.6));
    const mutateIndex = result.stderr.indexOf(MUTATE_SENTINEL);
    const failureIndex = result.stderr.indexOf("composite apply: boom");
    expect(warningIndex).toBeGreaterThanOrEqual(0);
    expect(mutateIndex).toBeGreaterThanOrEqual(0);
    expect(failureIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeLessThan(mutateIndex);
    expect(mutateIndex).toBeLessThan(failureIndex);
    expect(result.code).toBe(1);
  });

  test("I4: inert warnings follow knob-scope warnings and sort by metadata.name", async () => {
    writeNodeRun("a-tuning", "gpu1", { budget: { memoryGiB: 4 } });
    writeNodeRun("gpu1", "gpu1", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    writeNodeRun("gpu2", "gpu2", {
      budget: { memoryGiB: 6 },
      residency: { safetyMarginRatio: 0.5 },
    });
    const path = writeComposite("composite.yaml", [workload("gpu2"), workload("gpu1")]);

    const result = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));

    expect(result.code).toBe(0);
    const warningLines = result.stderr
      .split("\n")
      .filter((line) => line.startsWith(WARNING_PREFIX));
    expect(warningLines).toHaveLength(3);
    expect(warningLines[0] ?? "").toContain("NodeRun 'a-tuning'");
    expect(warningLines[1] ?? "").toBe(inert("gpu1", 8, 0.6));
    expect(warningLines[2] ?? "").toBe(inert("gpu2", 6, 0.5));
  });

  test("I5: only correctly scoped inert knobs on included workload nodes warn", async () => {
    writeNodeRun("gpu1", "gpu1", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    writeNodeRun("gpu2", "gpu2", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    writeNodeRun("gpu3", "gpu3", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    writeNodeRun("auto", "elsewhere", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    writeNodeRun("gpu4", "gpu4", { budget: { memoryGiB: 8 } });
    writeNodeRun("gpu5", "gpu5", { residency: { safetyMarginRatio: 0.6 } });
    writeNodeRun("gpu6-tuning", "gpu6", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    const path = writeComposite("composite.yaml", [
      workload("gpu1"),
      workload("gpu2", { enabled: false }),
      workload("gpu3", { gateway: true }),
      workload("auto"),
      workload("gpu4"),
      workload("gpu5"),
      workload("gpu6"),
    ]);

    const result = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));

    expect(result.code).toBe(0);
    const warningLines = result.stderr
      .split("\n")
      .filter((line) => line.startsWith(WARNING_PREFIX));
    expect(warningLines.some((line) => line.includes("NodeRun 'gpu6-tuning'"))).toBe(true);
    const inertLines = warningLines.filter(
      (line) =>
        line.includes("spec.residency.safetyMarginRatio") &&
        line.includes("overrides the computed one"),
    );
    expect(inertLines).toEqual([inert("gpu1", 8, 0.6)]);
  });

  test("G1: remote-node dispatch does not inspect local NodeRun state", async () => {
    setGlobals({ ...EMPTY_GLOBALS, nodeName: "remote-gpu" });
    writeNodeRun("gpu1", "gpu1", {
      budget: { memoryGiB: 8 },
      residency: { safetyMarginRatio: 0.6 },
    });
    const path = writeComposite("composite.yaml", [workload("gpu1")]);
    installCompositeApplyFake("ok");

    const result = await capture(() => runComposite(["apply", "-f", path]));

    expect(result.stderr).not.toContain("warning:");
    expect(result.code).toBe(0);
  });

  test("G2: an unreadable NodeRun store leaves dry-run output unchanged", async () => {
    resetWorkloadsDir();
    const path = writeComposite("composite.yaml", [workload("gpu1")]);
    const control = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));
    rmSync(workloadsDir, { recursive: true, force: true });
    writeFileSync(workloadsDir, "not a directory", "utf8");

    const result = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));

    expect(result.stdout).toBe(control.stdout);
    expect(result.code).toBe(control.code);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("warning:");
  });
});
