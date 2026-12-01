import { expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../../src/router.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";

test("residencyStatus only includes native generation evidence on an owned opt-in query", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "llamactl-native-generation-status-"));
  const keys = [
    "LLAMACTL_WORKLOADS_DIR",
    "LOCAL_AI_RUNTIME_DIR",
    "LLAMACTL_CONFIG",
    "DEV_STORAGE",
    "LLAMACTL_RESIDENCY_STORE",
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: tmp,
    LOCAL_AI_RUNTIME_DIR: join(tmp, "runtime"),
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "operations.sqlite"),
  });
  try {
    const row = {
      workload: "worker",
      kind: "ModelHost" as const,
      specDigest: "a".repeat(64),
      generationId: "b".repeat(64),
    };
    const capture = mock(() => ({ nativeGenerationsObservedAtMs: 100, nativeGenerations: [row] }));
    const caller = router.createCaller({
      managedLaunchAdmission: {
        run: () => Promise.resolve({ ran: false, detail: "read-only" }),
        ownsNode: (node) => node === "gpu1",
        ownerNodeId: "gpu1",
        readNativeGenerationStatus: capture,
      },
    });
    expect(await caller.residencyStatus({ node: "gpu1" })).not.toHaveProperty("nativeGenerations");
    expect(
      await caller.residencyStatus({ node: "gpu2", includeGenerations: true }),
    ).not.toHaveProperty("nativeGenerations");
    expect(capture).not.toHaveBeenCalled();
    expect(await caller.residencyStatus({ node: "gpu1", includeGenerations: true })).toMatchObject({
      nativeGenerationsObservedAtMs: 100,
      nativeGenerations: [row],
    });
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});
