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
type NodeRunReconcileResult = Awaited<
  ReturnType<NonNullable<ReconcilePassDeps["reconcileNodeRuns"]>>
>;

type ShadowedNodeRun = {
  file: string;
  name: string;
  shadowedBy: string;
};

const SH: ShadowedNodeRun[] = [
  { file: "mac-mini-tuning.yaml", name: "mac-mini", shadowedBy: "mac-mini.yaml" },
];

function macMiniResultReport(): Omit<NodeRunCallbackReport, "manifestName"> {
  return {
    name: "mac-mini",
    node: "mac-mini",
    phase: "Converged",
    actions: 0,
    errors: 0,
  };
}

function baseDeps(): Pick<ReconcilePassDeps, "reconcileModelRuns"> {
  return {
    reconcileModelRuns: () => Promise.resolve({ reports: [], errors: 0 }),
  };
}

async function capturePass(deps: ReconcilePassDeps): Promise<string> {
  const tmp = mkdtempSync(join(tmpdir(), "llamactl-controller-shadowed-noderun-"));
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
      deps,
    );
    return chunks.join("");
  } finally {
    outSpy.mockRestore();
    rmSync(tmp, { recursive: true, force: true });
  }
}

function shadowLineIndex(lines: string[]): number {
  return lines.findIndex((line) =>
    /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] noderun file mac-mini-tuning\.yaml: warning: NodeRun file 'mac-mini-tuning\.yaml' sets metadata\.name 'mac-mini'/.test(
      line,
    ),
  );
}

describe("controller shadowed NodeRun warnings (#519)", () => {
  test("C1 RED: a shadowed-file warning follows the converged NodeRun report", async () => {
    const report = macMiniResultReport();
    const result: NodeRunReconcileResult & { shadowed: ShadowedNodeRun[] } = {
      reports: [report],
      errors: 0,
      shadowed: SH,
    };
    const stdout = await capturePass({
      ...baseDeps(),
      reconcileNodeRuns: (
        opts,
      ): ReturnType<NonNullable<ReconcilePassDeps["reconcileNodeRuns"]>> => {
        opts.onReport?.({ ...report, manifestName: "mac-mini" });
        return Promise.resolve(result);
      },
    });
    const lines = stdout.split("\n");
    const reportIndex = lines.findIndex((line) =>
      line.endsWith("noderun/mac-mini on mac-mini: Converged"),
    );

    expect(stdout).toMatch(
      /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] noderun file mac-mini-tuning\.yaml: warning: NodeRun file 'mac-mini-tuning\.yaml' sets metadata\.name 'mac-mini'/m,
    );
    expect(reportIndex).toBeGreaterThanOrEqual(0);
    expect(shadowLineIndex(lines)).toBeGreaterThan(reportIndex);
  });

  test("C2 guard: a result without a shadowed field prints no shadowed-file lines", async () => {
    const stdout = await capturePass({
      ...baseDeps(),
      reconcileNodeRuns: (): ReturnType<NonNullable<ReconcilePassDeps["reconcileNodeRuns"]>> =>
        Promise.resolve({ reports: [], errors: 0 }),
    });

    expect(stdout.includes("noderun file ")).toBe(false);
  });

  test("C3 RED: shadowed-file warnings precede the idle line when there are no reports", async () => {
    const result: NodeRunReconcileResult & { shadowed: ShadowedNodeRun[] } = {
      reports: [],
      errors: 0,
      shadowed: SH,
    };
    const stdout = await capturePass({
      ...baseDeps(),
      reconcileNodeRuns: (): ReturnType<NonNullable<ReconcilePassDeps["reconcileNodeRuns"]>> =>
        Promise.resolve(result),
    });
    const lines = stdout.split("\n");
    const shadowIndex = shadowLineIndex(lines);
    const idleIndex = lines.findIndex((line) => line.includes("idle (no manifests in"));

    expect(shadowIndex).toBeGreaterThanOrEqual(0);
    expect(idleIndex).toBeGreaterThanOrEqual(0);
    expect(shadowIndex).toBeLessThan(idleIndex);
  });
});
