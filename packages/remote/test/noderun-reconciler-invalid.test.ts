import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { InstallResult } from "../src/infra/install.js";
import type { InstalledInfra } from "../src/infra/layout.js";
import type { NodeRunInfraClient } from "../src/workload/noderun-apply.js";

import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import {
  type NodeRunReconcileOptions,
  type NodeRunReconcileResult,
  reconcileNodeRunsOnce,
} from "../src/workload/noderun-reconciler.js";

const originalEnv = { ...process.env };
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-noderun-reconciler-invalid-"));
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

function writeInvalidMacMini(targetDir: string): void {
  writeYaml(
    targetDir,
    "bad.yaml",
    `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: mac-mini
spec:
  node: mac-mini
  residency:
    minResidencySecs: 60
`,
  );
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

function reconcileOptions(workloadsDir: string): NodeRunReconcileOptions {
  return {
    workloadsDir,
    getClient: () => mockClient(),
    getArtifactResolver: () => (): Promise<{ tarballUrl: string; sha256: string }> => {
      throw new Error("resolver must not be called");
    },
  };
}

async function reconcile(workloadsDir: string): Promise<NodeRunReconcileResult> {
  return await reconcileNodeRunsOnce(reconcileOptions(workloadsDir));
}

function invalidOf(result: unknown): unknown {
  return (result as Record<string, unknown>)["invalid"];
}

describe("reconcileNodeRunsOnce invalid NodeRuns (#519)", () => {
  test("R1 RED: the pass reports invalid files without counting them as reconcile errors", async () => {
    writeCanonicalMacMini(dir);
    writeInvalidMacMini(dir);

    const result = await reconcile(dir);

    expect(invalidOf(result)).toEqual([
      {
        file: "bad.yaml",
        name: "mac-mini",
        node: "mac-mini",
        error: expect.stringContaining("minResidencySecs") as unknown,
      },
    ]);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.name).toBe("mac-mini");
    expect(result.reports[0]?.phase).toBe("Converged");
    expect(result.errors).toBe(0);
  });

  test("R2 RED: an invalid-only directory yields no reports and no errors", async () => {
    writeInvalidMacMini(dir);

    const result = await reconcile(dir);

    expect(result.reports).toEqual([]);
    expect(result.errors).toBe(0);
    expect(invalidOf(result)).toHaveLength(1);
  });

  test("R3 RED: the invalid report is independent of the manifest filter", async () => {
    writeCanonicalMacMini(dir);
    writeInvalidMacMini(dir);

    const result = await reconcileNodeRunsOnce({
      ...reconcileOptions(dir),
      filter: () => false,
    });

    expect(result.reports).toEqual([]);
    expect(result.errors).toBe(0);
    expect(invalidOf(result)).toEqual([
      expect.objectContaining({ file: "bad.yaml", name: "mac-mini", node: "mac-mini" }),
    ]);
  });

  test("R4 guard: a valid-only pass carries no invalid field", async () => {
    writeCanonicalMacMini(dir);

    const result = await reconcile(dir);

    expect("invalid" in result).toBe(false);
  });

  test("R5 guard: an invalid-report read failure never fails the pass", async () => {
    writeCanonicalMacMini(dir);
    writeInvalidMacMini(dir);
    const opts = Object.assign(reconcileOptions(dir), {
      listInvalid: (): never => {
        throw new Error("boom");
      },
    });

    const result = await reconcileNodeRunsOnce(opts);

    expect(result.reports).toHaveLength(1);
    expect(result.errors).toBe(0);
    expect("invalid" in result).toBe(false);
  });
});
