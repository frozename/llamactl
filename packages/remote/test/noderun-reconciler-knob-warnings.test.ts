import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { InstallResult } from "../src/infra/install.js";
import type { InstalledInfra } from "../src/infra/layout.js";
import type { NodeRunInfraClient } from "../src/workload/noderun-apply.js";

import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import {
  type NodeRunReconcileResult,
  reconcileNodeRunsOnce,
} from "../src/workload/noderun-reconciler.js";
import {
  type NodeRun,
  nodeRunInertKnobWarnings,
  nodeRunKnobScopeMismatch,
  NodeRunSchema,
} from "../src/workload/noderun-schema.js";
import { saveNodeRun } from "../src/workload/noderun-store.js";

let dir = "";

const installed: InstalledInfra[] = [{ pkg: "llama-cpp", versions: ["b4500"], active: "b4500" }];

function manifest(
  name: string,
  node: string,
  knobs: {
    budget?: { memoryGiB: number };
    residency?: {
      safetyMarginRatio?: number;
      switchCooldownSeconds?: number;
    };
  } = {},
): NodeRun {
  return NodeRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name },
    spec: {
      node,
      ...(knobs.budget === undefined ? {} : { budget: knobs.budget }),
      ...(knobs.residency === undefined ? {} : { residency: knobs.residency }),
      infra: [{ pkg: "llama-cpp", version: "b4500" }],
    },
  });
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

function rejectingClient(err: Error): NodeRunInfraClient {
  return {
    ...mockClient(),
    infraList: {
      query: (): Promise<InstalledInfra[]> => Promise.reject(err),
    },
  };
}

async function reconcile(
  workloadsDir: string,
  client: NodeRunInfraClient,
  callbackWarnings: (warnings: string[] | undefined) => void = () => undefined,
): Promise<NodeRunReconcileResult> {
  return await reconcileNodeRunsOnce({
    workloadsDir,
    getClient: () => client,
    getArtifactResolver: () => (): Promise<{ tarballUrl: string; sha256: string }> =>
      Promise.resolve({ tarballUrl: "https://x", sha256: "a".repeat(64) }),
    onReport: (r) => {
      callbackWarnings((r as { warnings?: string[] }).warnings);
    },
  });
}

function warningsOf(report: unknown): string[] | undefined {
  return (report as { warnings?: string[] }).warnings;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-noderun-knob-warnings-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("reconcileNodeRunsOnce knob warnings (#519)", () => {
  test("R1: a correctly scoped explicit budget plus inert ratio reports the inert warning", async () => {
    const parsed = manifest("gpu1", "gpu1", {
      budget: { memoryGiB: 24 },
      residency: { safetyMarginRatio: 0.6 },
    });
    saveNodeRun(parsed, dir);
    const expected = nodeRunInertKnobWarnings(parsed);
    const seen: (string[] | undefined)[] = [];

    const result = await reconcile(dir, mockClient(installed), (warnings) => {
      seen.push(warnings);
    });

    expect(result.reports).toHaveLength(1);
    expect(warningsOf(result.reports[0])).toEqual(expected);
    expect((warningsOf(result.reports[0]) ?? []).join("\n")).toContain("safetyMarginRatio 0.6");
    expect(seen[0]).toEqual(expected);
  });

  test("R2: a mis-scoped residency knob reports the scope warning without refusing the run", async () => {
    const parsed = manifest("gpu1-knobs", "gpu1", {
      residency: { switchCooldownSeconds: 60 },
    });
    saveNodeRun(parsed, dir);
    const scopeText = nodeRunKnobScopeMismatch(parsed);
    expect(scopeText).not.toBeNull();
    if (scopeText === null) throw new Error("test fixture must be knob-scope mismatched");

    const scopedDir = mkdtempSync(join(tmpdir(), "llamactl-noderun-knob-warning-scope-"));
    let scopedResult: Awaited<ReturnType<typeof reconcile>>;
    let result: Awaited<ReturnType<typeof reconcile>>;
    try {
      saveNodeRun(manifest("gpu1", "gpu1"), scopedDir);
      scopedResult = await reconcile(scopedDir, mockClient(installed));
      result = await reconcile(dir, mockClient(installed));
    } finally {
      rmSync(scopedDir, { recursive: true, force: true });
    }

    expect(result.reports[0]?.phase).toBe(scopedResult.reports[0]?.phase);
    expect(result.reports[0]?.actions).toBe(scopedResult.reports[0]?.actions);
    expect(warningsOf(result.reports[0])).toEqual([scopeText]);
  });

  test("R3: a mis-scoped explicit budget plus inert ratio reports scope before inert warnings", async () => {
    const parsed = manifest("gpu1-knobs", "gpu1", {
      budget: { memoryGiB: 24 },
      residency: { safetyMarginRatio: 0.6 },
    });
    saveNodeRun(parsed, dir);
    const scopeText = nodeRunKnobScopeMismatch(parsed);
    expect(scopeText).not.toBeNull();
    if (scopeText === null) throw new Error("test fixture must be knob-scope mismatched");

    const result = await reconcile(dir, mockClient(installed));

    expect(warningsOf(result.reports[0])).toEqual([scopeText, ...nodeRunInertKnobWarnings(parsed)]);
  });

  test("R4: an infra-only NodeRun carries no warnings key", async () => {
    saveNodeRun(manifest("gpu1-infra", "gpu1"), dir);

    const result = await reconcile(dir, mockClient(installed));

    expect(result.reports).toHaveLength(1);
    expect("warnings" in (result.reports[0] ?? {})).toBe(false);
  });

  test("R5: knob warnings survive a failed node query", async () => {
    const parsed = manifest("gpu1", "gpu1", {
      budget: { memoryGiB: 24 },
      residency: { safetyMarginRatio: 0.6 },
    });
    saveNodeRun(parsed, dir);

    const result = await reconcile(dir, rejectingClient(new Error("boom")));

    expect(result.reports[0]?.phase).toBe("Failed");
    expect(warningsOf(result.reports[0])).toEqual(nodeRunInertKnobWarnings(parsed));
  });
});
