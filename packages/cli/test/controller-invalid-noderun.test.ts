import { describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as controllerModule from "../src/commands/controller.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

type ControllerPassState = controllerModule.ControllerPassState;
type ReconcilePassDeps = controllerModule.ReconcilePassDeps;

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

type InvalidNodeRun = {
  file: string;
  name: string;
  node: string;
  error: string;
};

type InvalidNodeRunLines = (
  invalid: readonly InvalidNodeRun[] | undefined,
  iso: string,
) => string[];

const SH: ShadowedNodeRun[] = [
  { file: "mac-mini-tuning.yaml", name: "mac-mini", shadowedBy: "mac-mini.yaml" },
];

const INVALID: InvalidNodeRun[] = [
  {
    file: "bad.yaml",
    name: "mac-mini",
    node: "mac-mini",
    error: 'spec.residency: Unrecognized key: "minResidencySecs"',
  },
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
  const tmp = mkdtempSync(join(tmpdir(), "llamactl-controller-invalid-noderun-"));
  const state: ControllerPassState = { errors: new Map(), oom: { last: null, pendingKills: 0 } };
  const chunks: string[] = [];
  const outSpy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    await controllerModule.runReconcilePass(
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

function invalidLineIndex(lines: string[]): number {
  return lines.findIndex((line) =>
    /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] noderun file bad\.yaml: warning: NodeRun file 'bad\.yaml' \(metadata\.name 'mac-mini', spec\.node 'mac-mini'\) failed validation: /.test(
      line,
    ),
  );
}

function shadowLineIndex(lines: string[]): number {
  return lines.findIndex((line) =>
    /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] noderun file mac-mini-tuning\.yaml: warning: NodeRun file 'mac-mini-tuning\.yaml' sets metadata\.name 'mac-mini'/.test(
      line,
    ),
  );
}

describe("controller invalid NodeRun warnings (#519)", () => {
  test("C1 RED: an invalid-file warning follows the converged NodeRun report", async () => {
    const report = macMiniResultReport();
    const result: NodeRunReconcileResult & { invalid: InvalidNodeRun[] } = {
      reports: [report],
      errors: 0,
      invalid: INVALID,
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
      /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] noderun file bad\.yaml: warning: NodeRun file 'bad\.yaml' \(metadata\.name 'mac-mini', spec\.node 'mac-mini'\) failed validation: /m,
    );
    expect(reportIndex).toBeGreaterThanOrEqual(0);
    expect(invalidLineIndex(lines)).toBeGreaterThan(reportIndex);
  });

  test("C2 RED: invalid-file warnings follow shadowed warnings and precede the idle line", async () => {
    const result: NodeRunReconcileResult & {
      shadowed: ShadowedNodeRun[];
      invalid: InvalidNodeRun[];
    } = {
      reports: [],
      errors: 0,
      shadowed: SH,
      invalid: INVALID,
    };
    const stdout = await capturePass({
      ...baseDeps(),
      reconcileNodeRuns: (): ReturnType<NonNullable<ReconcilePassDeps["reconcileNodeRuns"]>> =>
        Promise.resolve(result),
    });
    const lines = stdout.split("\n");
    const shadowIndex = shadowLineIndex(lines);
    const invalidIndex = invalidLineIndex(lines);
    const idleIndex = lines.findIndex((line) => line.includes("idle (no manifests in"));

    expect(shadowIndex).toBeGreaterThanOrEqual(0);
    expect(invalidIndex).toBeGreaterThanOrEqual(0);
    expect(idleIndex).toBeGreaterThanOrEqual(0);
    expect(shadowIndex).toBeLessThan(invalidIndex);
    expect(invalidIndex).toBeLessThan(idleIndex);
  });

  test("C3 guard: a result without an invalid field prints no invalid-file lines", async () => {
    const stdout = await capturePass({
      ...baseDeps(),
      reconcileNodeRuns: (): ReturnType<NonNullable<ReconcilePassDeps["reconcileNodeRuns"]>> =>
        Promise.resolve({ reports: [], errors: 0 }),
    });

    expect(stdout.includes("noderun file bad.yaml")).toBe(false);
  });

  test("C4 RED: invalidNodeRunLines formats entries and accepts an absent field", () => {
    const fn = (controllerModule as Record<string, unknown>)["invalidNodeRunLines"];
    expect(typeof fn).toBe("function");
    if (typeof fn !== "function") return;
    const invalidNodeRunLines = fn as InvalidNodeRunLines;
    const iso = "2026-12-05T00:00:00.000Z";

    const lines = invalidNodeRunLines(INVALID, iso);

    expect(lines).toHaveLength(1);
    expect(
      lines[0]?.startsWith("[2026-12-05T00:00:00.000Z] noderun file bad.yaml: warning: "),
    ).toBe(true);
    expect(invalidNodeRunLines(undefined, iso)).toEqual([]);
  });
});
