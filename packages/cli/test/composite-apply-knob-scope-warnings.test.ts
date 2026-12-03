import type { NodeClient } from "@llamactl/remote";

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

// RED coverage for #519: composite apply must surface local NodeRun knob-scope
// warnings before dispatch without changing the existing stdout/exit contract.

const WARNING_PREFIX = "composite apply: warning: ";
const MUTATE_SENTINEL = "__MUTATE_CALLED__";

let runtimeDir = "";
let compositesDir = "";
let workloadsDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-composite-knob-scope-"));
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
  residency?: { minResidencySeconds: number };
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

function warningPrefix(name: string, knobs: string, node: string): string {
  return `${WARNING_PREFIX}NodeRun '${name}' sets ${knobs} but metadata.name '${name}' differs from spec.node '${node}'`;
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

describe("composite apply NodeRun knob-scope warnings (#519)", () => {
  test("C1: dry-run warns once for a mis-scoped NodeRun on an enabled workload node", async () => {
    writeNodeRun("gpu1-tuning", "gpu1", { residency: { minResidencySeconds: 60 } });
    const path = writeComposite("composite.yaml", [workload("gpu1")]);

    const result = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("dry-run composite/");
    const warning = warningPrefix("gpu1-tuning", "spec.residency", "gpu1");
    const firstWarningIndex = result.stderr.indexOf(warning);
    expect(firstWarningIndex).toBeGreaterThanOrEqual(0);
    expect(result.stderr.indexOf(warning, firstWarningIndex + 1)).toBe(-1);
  });

  test("C2: wet-run warnings are emitted before the compositeApply mutation", async () => {
    writeNodeRun("gpu1-tuning", "gpu1", { residency: { minResidencySeconds: 60 } });
    const path = writeComposite("composite.yaml", [workload("gpu1")]);
    installCompositeApplyFake();

    const result = await capture(() => runComposite(["apply", "-f", path]));

    const warningIndex = result.stderr.indexOf(
      warningPrefix("gpu1-tuning", "spec.residency", "gpu1"),
    );
    const mutateIndex = result.stderr.indexOf(MUTATE_SENTINEL);
    expect(warningIndex).toBeGreaterThanOrEqual(0);
    expect(mutateIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeLessThan(mutateIndex);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("composite phase: Ready");
  });

  test("C3: warnings are deduped across workload nodes and sorted by metadata.name", async () => {
    writeNodeRun("gpu1", "gpu2", { residency: { minResidencySeconds: 60 } });
    writeNodeRun("a-tuning", "gpu1", { budget: { memoryGiB: 8 } });
    const path = writeComposite("composite.yaml", [workload("gpu2"), workload("gpu1")]);

    const result = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));

    expect(result.code).toBe(0);
    const warningLines = result.stderr
      .split("\n")
      .filter((line) => line.startsWith(WARNING_PREFIX));
    expect(warningLines).toHaveLength(2);
    expect(warningLines[0] ?? "").toContain("NodeRun 'a-tuning'");
    expect(warningLines[1] ?? "").toContain("NodeRun 'gpu1'");
    expect(warningLines.filter((line) => line.includes("NodeRun 'gpu1'"))).toHaveLength(1);
  });

  test("C4: warnings are emitted before a mutation failure", async () => {
    writeNodeRun("gpu1-tuning", "gpu1", { residency: { minResidencySeconds: 60 } });
    const path = writeComposite("composite.yaml", [workload("gpu1")]);
    installCompositeApplyFake("reject");

    const result = await capture(() => runComposite(["apply", "-f", path]));

    const warningIndex = result.stderr.indexOf(
      warningPrefix("gpu1-tuning", "spec.residency", "gpu1"),
    );
    const mutateIndex = result.stderr.indexOf(MUTATE_SENTINEL);
    const failureIndex = result.stderr.indexOf("composite apply: boom");
    expect(warningIndex).toBeGreaterThanOrEqual(0);
    expect(mutateIndex).toBeGreaterThanOrEqual(0);
    expect(failureIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeLessThan(mutateIndex);
    expect(mutateIndex).toBeLessThan(failureIndex);
    expect(result.code).toBe(1);
  });

  test("G1: excluded or correctly scoped workloads do not warn", async () => {
    writeNodeRun("gpu1", "elsewhere", { residency: { minResidencySeconds: 60 } });
    writeNodeRun("gpu2", "elsewhere", { budget: { memoryGiB: 8 } });
    writeNodeRun("auto", "elsewhere", { residency: { minResidencySeconds: 60 } });
    const excludedPath = writeComposite("excluded.yaml", [
      workload("gpu1", { enabled: false }),
      workload("gpu2", { gateway: true }),
      workload("auto"),
    ]);

    const excluded = await capture(() => runComposite(["apply", "-f", excludedPath, "--dry-run"]));

    expect(excluded.code).toBe(0);
    expect(excluded.stderr).not.toContain("warning:");

    resetWorkloadsDir();
    writeNodeRun("gpu1", "gpu1", { residency: { minResidencySeconds: 60 } });
    const scopedPath = writeComposite("scoped.yaml", [workload("gpu1")]);

    const scoped = await capture(() => runComposite(["apply", "-f", scopedPath, "--dry-run"]));

    expect(scoped.code).toBe(0);
    expect(scoped.stderr).not.toContain("warning:");

    resetWorkloadsDir();
    writeNodeRun("gpu1", "gpu2", { residency: { minResidencySeconds: 60 } });
    const emptyPath = writeComposite("empty.yaml", []);

    const empty = await capture(() => runComposite(["apply", "-f", emptyPath, "--dry-run"]));

    expect(empty.code).toBe(0);
    expect(empty.stderr).not.toContain("warning:");
  });

  test("G2: an unreadable NodeRun directory leaves dry-run output unchanged", async () => {
    const path = writeComposite("composite.yaml", [workload("gpu1")]);
    const control = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));
    rmSync(workloadsDir, { recursive: true, force: true });
    writeFileSync(workloadsDir, "not a directory", "utf8");

    const result = await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));

    expect(result.code).toBe(control.code);
    expect(result.stdout).toBe(control.stdout);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("dry-run composite/");
    expect(result.stderr).not.toContain("warning:");
  });

  test("G3: remote-node dispatch does not inspect local NodeRun state", async () => {
    setGlobals({ ...EMPTY_GLOBALS, nodeName: "remote-gpu" });
    writeNodeRun("gpu1-tuning", "gpu1", { residency: { minResidencySeconds: 60 } });
    const path = writeComposite("composite.yaml", [workload("gpu1")]);
    installCompositeApplyFake();

    const result = await capture(() => runComposite(["apply", "-f", path]));

    expect(result.code).toBe(0);
    expect(result.stderr).toContain(MUTATE_SENTINEL);
    expect(result.stderr).not.toContain("warning:");
  });
});
