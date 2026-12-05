import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { InstallResult } from "../src/infra/install.js";
import type { InstalledInfra } from "../src/infra/layout.js";
import type { NodeRunInfraClient } from "../src/workload/noderun-apply.js";

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import {
  type NodeRunReconcileResult,
  reconcileNodeRunsOnce,
} from "../src/workload/noderun-reconciler.js";

const originalEnv = { ...process.env };
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-noderun-reconciler-shadowed-"));
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: dir,
    LLAMACTL_CONFIG: join(dir, "config-missing"),
    DEV_STORAGE: join(dir, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(dir, "operations.sqlite"),
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  dir = "";
});

function writeYaml(targetDir: string, file: string, text: string): void {
  writeFileSync(join(targetDir, file), text, "utf8");
}

function writeCanonicalMacMini(targetDir: string): void {
  writeYaml(
    targetDir,
    "mac-mini.yaml",
    `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: mac-mini
spec:
  node: mac-mini
  residency:
    safetyMarginRatio: 0.7
`,
  );
}

function writeTuningMacMini(targetDir: string): void {
  writeYaml(
    targetDir,
    "mac-mini-tuning.yaml",
    `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: mac-mini
spec:
  node: mac-mini
  residency:
    minResidencySeconds: 600
`,
  );
}

function writeMacMiniFixtures(targetDir: string): void {
  writeCanonicalMacMini(targetDir);
  writeTuningMacMini(targetDir);
}

function mockClient(live: InstalledInfra[] = []): NodeRunInfraClient {
  let after = live;
  let queried = false;
  return {
    infraList: {
      async query(): Promise<InstalledInfra[]> {
        await Promise.resolve();
        if (!queried) {
          queried = true;
          return live;
        }
        return after;
      },
    },
    infraInstall: {
      async mutate(input): Promise<{
        ok: true;
        state: "installed" | "already-present";
        versionDir: string;
        activated: boolean;
      }> {
        await Promise.resolve();
        const result: InstallResult = {
          ok: true,
          state: "installed",
          versionDir: `/fake/${input.pkg}/${input.version}`,
          activated: true,
        };
        after = [...after, { pkg: input.pkg, versions: [input.version], active: input.version }];
        return result;
      },
    },
    infraActivate: {
      async mutate(): Promise<{ ok: true }> {
        await Promise.resolve();
        return { ok: true as const };
      },
    },
    infraUninstall: {
      async mutate(): Promise<{ ok: true; mode: "package"; removed: true }> {
        await Promise.resolve();
        return { ok: true as const, mode: "package" as const, removed: true };
      },
    },
  };
}

async function reconcile(workloadsDir: string): Promise<NodeRunReconcileResult> {
  return await reconcileNodeRunsOnce({
    workloadsDir,
    getClient: () => mockClient(),
    getArtifactResolver: () => (): Promise<{ tarballUrl: string; sha256: string }> => {
      throw new Error("resolver must not be called");
    },
  });
}

const SHADOWED = [{ file: "mac-mini-tuning.yaml", name: "mac-mini", shadowedBy: "mac-mini.yaml" }];

function shadowedOf(result: unknown): unknown {
  return (result as Record<string, unknown>)["shadowed"];
}

describe("reconcileNodeRunsOnce shadowed NodeRuns (#519)", () => {
  test("R1 RED: the pass reports shadowed duplicates without changing the canonical reconcile outcome", async () => {
    writeMacMiniFixtures(dir);

    const result = await reconcile(dir);

    expect(shadowedOf(result)).toEqual(SHADOWED);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.name).toBe("mac-mini");
    expect(result.reports[0]?.phase).toBe("Converged");
    expect(result.errors).toBe(0);

    const baselineDir = mkdtempSync(join(tmpdir(), "llamactl-noderun-shadowed-baseline-"));
    try {
      writeCanonicalMacMini(baselineDir);
      const baseline = await reconcile(baselineDir);
      expect(result.errors).toBe(baseline.errors);
      expect(result.reports[0]?.phase).toBe(baseline.reports[0]?.phase);
    } finally {
      rmSync(baselineDir, { recursive: true, force: true });
    }
  });

  test("R2 guard: a pass without duplicates carries no shadowed field", async () => {
    writeCanonicalMacMini(dir);

    const result = await reconcile(dir);

    expect("shadowed" in result).toBe(false);
  });

  test("R4: a shadowed-report read failure never fails the pass", async () => {
    writeMacMiniFixtures(dir);
    let calls = 0;

    const result = await reconcileNodeRunsOnce({
      workloadsDir: dir,
      getClient: () => mockClient(),
      getArtifactResolver: () => (): Promise<{ tarballUrl: string; sha256: string }> => {
        throw new Error("resolver must not be called");
      },
      listShadowed: () => {
        calls += 1;
        throw new Error("EACCES: shadow read failed");
      },
    });

    expect(calls).toBe(1);
    expect("shadowed" in result).toBe(false);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.name).toBe("mac-mini");
    expect(result.reports[0]?.phase).toBe("Converged");
    expect(result.errors).toBe(0);
  });

  test("R3 guard: reconciliation leaves a shadowed duplicate byte-identical", async () => {
    writeMacMiniFixtures(dir);
    const before = readFileSync(join(dir, "mac-mini-tuning.yaml"), "utf8");

    await reconcile(dir);

    expect(readFileSync(join(dir, "mac-mini-tuning.yaml"), "utf8")).toBe(before);
  });
});
