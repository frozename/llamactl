import { describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type ControllerPassState,
  type ReconcilePassDeps,
  runReconcilePass,
} from "../src/commands/controller.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

type NodeRunReconcileOpts = Parameters<NonNullable<ReconcilePassDeps["reconcileNodeRuns"]>>[0];
type NodeRunCallbackReport = Parameters<NonNullable<NodeRunReconcileOpts["onReport"]>>[0];

function warningPassDeps(): ReconcilePassDeps {
  const first: NodeRunCallbackReport & { warnings: string[] } = {
    name: "gpu1",
    node: "gpu1",
    manifestName: "gpu1",
    phase: "Converged",
    actions: 0,
    errors: 0,
    warnings: ["W-ONE", "W-TWO"],
  };
  const second: NodeRunCallbackReport = {
    name: "gpu2",
    node: "gpu2",
    manifestName: "gpu2",
    phase: "Converged",
    actions: 0,
    errors: 0,
  };
  return {
    reconcileModelRuns: () => Promise.resolve({ reports: [], errors: 0 }),
    reconcileNodeRuns: (opts): ReturnType<NonNullable<ReconcilePassDeps["reconcileNodeRuns"]>> => {
      opts.onReport?.(first);
      opts.onReport?.(second);
      return Promise.resolve({ reports: [first, second], errors: 0 });
    },
  };
}

async function captureWarningPass(): Promise<string> {
  const tmp = mkdtempSync(join(tmpdir(), "llamactl-controller-noderun-warnings-"));
  const state: ControllerPassState = { errors: new Map(), oom: { last: null, pendingKills: 0 } };
  const chunks: string[] = [];
  const outSpy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    await runReconcilePass(
      tmp,
      () => null,
      () => undefined,
      state,
      warningPassDeps(),
    );
    return chunks.join("");
  } finally {
    outSpy.mockRestore();
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("controller NodeRun knob warnings (#519)", () => {
  test("C1: warning entries follow their NodeRun report in order", async () => {
    const stdout = await captureWarningPass();
    const lines = stdout.split("\n");
    const index = lines.findIndex((line) => line.endsWith("noderun/gpu1 on gpu1: Converged"));

    expect(index).toBeGreaterThanOrEqual(0);
    expect(lines[index + 1]?.endsWith("noderun/gpu1 on gpu1: warning: W-ONE")).toBe(true);
    expect(lines[index + 2]?.endsWith("noderun/gpu1 on gpu1: warning: W-TWO")).toBe(true);
    for (const line of [lines[index], lines[index + 1], lines[index + 2]]) {
      expect(line).toMatch(/^\[\d{4}-\d{2}-\d{2}T[^\]]+\] /);
    }
  });

  test("C2: a NodeRun without warnings prints no warning lines", async () => {
    const stdout = await captureWarningPass();
    const lines = stdout.split("\n");

    expect(lines.some((line) => line.includes("noderun/gpu2 on gpu2: warning:"))).toBe(false);
    expect(lines.some((line) => line.endsWith("noderun/gpu2 on gpu2: Converged"))).toBe(true);
  });
});
