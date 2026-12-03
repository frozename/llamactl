// #519: duplicate NodeRun files must collapse to one manifest per metadata.name.
// The canonical <name>.yaml wins when present; otherwise the lowest file name
// wins. The pinned base returns every duplicate, so D1-D4 fail BY ASSERTION.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import type { InstallResult } from "../../src/infra/install.js";
import type { InstalledInfra } from "../../src/infra/layout.js";
import type { NodeRunInfraClient } from "../../src/workload/noderun-apply.js";
import type { NodeRun } from "../../src/workload/noderun-schema.js";

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { reconcileNodeRunsOnce } from "../../src/workload/noderun-reconciler.js";
import { listNodeRuns } from "../../src/workload/noderun-store.js";

const originalEnv = { ...process.env };
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-noderun-store-duplicates-"));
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

function writeNodeRunFile(file: string, name: string, ratio: number): void {
  writeFileSync(
    join(dir, file),
    `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: ${name}
spec:
  node: ${name}
  residency:
    safetyMarginRatio: ${String(ratio)}
  infra: []
`,
    "utf8",
  );
}

function fakeClient(): NodeRunInfraClient {
  return {
    infraList: {
      async query(): Promise<InstalledInfra[]> {
        await Promise.resolve();
        return [];
      },
    },
    infraInstall: {
      async mutate(): Promise<InstallResult> {
        await Promise.resolve();
        return {
          ok: true,
          state: "installed",
          versionDir: "/fake/unused",
          activated: true,
        };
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

describe("listNodeRuns duplicate names (#519)", () => {
  test("D1: the canonical file wins over duplicate copies", () => {
    writeNodeRunFile("gpu1.yaml", "gpu1", 0.9);
    writeNodeRunFile("a-gpu1-copy.yaml", "gpu1", 0.5);
    writeNodeRunFile("z-gpu1-copy.yaml", "gpu1", 0.6);

    const entries = listNodeRuns(dir).filter((row) => row.metadata.name === "gpu1");

    expect(entries).toHaveLength(1);
    expect(entries[0]?.spec.residency?.safetyMarginRatio).toBe(0.9);
  });

  test("D2: without a canonical file, the lowest file name wins", () => {
    writeNodeRunFile("gpu1-b.yaml", "gpu1", 0.6);
    writeNodeRunFile("gpu1-a.yaml", "gpu1", 0.5);

    const entries = listNodeRuns(dir).filter((row) => row.metadata.name === "gpu1");

    expect(entries).toHaveLength(1);
    expect(entries[0]?.spec.residency?.safetyMarginRatio).toBe(0.5);
  });

  test("D3: distinct names are kept once each and sorted", () => {
    writeNodeRunFile("gpu1.yaml", "gpu1", 0.9);
    writeNodeRunFile("gpu1-copy.yaml", "gpu1", 0.5);
    writeNodeRunFile("gpu2.yaml", "gpu2", 0.8);

    const rows = listNodeRuns(dir);

    expect(rows.map((row) => row.metadata.name)).toEqual(["gpu1", "gpu2"]);
    expect(
      rows.find((row) => row.metadata.name === "gpu1")?.spec.residency?.safetyMarginRatio,
    ).toBe(0.9);
  });

  // Guard: this behavior already passes on the pinned base. A file whose own
  // name is not <metadata.name>.yaml must remain visible when it is unique.
  test("G1: a unique NodeRun under a non-canonical file name is still listed", () => {
    writeNodeRunFile("node-a.yaml", "gpu3", 0.7);

    expect(listNodeRuns(dir).map((row) => row.metadata.name)).toEqual(["gpu3"]);
  });
});

describe("reconcileNodeRunsOnce duplicate names (#519)", () => {
  test("D4: the reconciler never clobbers the canonical file with a duplicate copy", async () => {
    writeNodeRunFile("gpu1.yaml", "gpu1", 0.9);
    writeNodeRunFile("a-copy.yaml", "gpu1", 0.5);
    const copyBefore = readFileSync(join(dir, "a-copy.yaml"), "utf8");

    const result = await reconcileNodeRunsOnce({
      workloadsDir: dir,
      getClient: () => fakeClient(),
      getArtifactResolver: () => (): Promise<{ tarballUrl: string; sha256: string }> =>
        Promise.resolve({ tarballUrl: "https://example.invalid/x.tgz", sha256: "a".repeat(64) }),
    });

    expect(result.reports.filter((report) => report.name === "gpu1")).toHaveLength(1);
    const canonical = parseYaml(readFileSync(join(dir, "gpu1.yaml"), "utf8")) as NodeRun;
    expect(canonical.spec.residency?.safetyMarginRatio).toBe(0.9);
    expect(readFileSync(join(dir, "a-copy.yaml"), "utf8")).toBe(copyBefore);
  });
});
