import type { config as kubecfg, workloadApply, workloadStore } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ApplyResult } from "../../remote/src/workload/apply.js";

import {
  type NodeRun,
  nodeRunInertKnobWarnings,
  nodeRunKnobScopeMismatch,
} from "../../remote/src/workload/noderun-schema.js";
import { runExpose } from "../src/commands/expose.js";
import { mkdirSync, mkdtempSync, rmSync } from "../src/safe-fs.js";

// Part of #519: expose must surface inert NodeRun budget and residency knobs
// without changing admission, stdout, or the exit code.

interface ExposeDeps {
  applyOne?: typeof workloadApply.applyOne;
  saveWorkload?: typeof workloadStore.saveWorkload;
  loadConfig?: typeof kubecfg.loadConfig;
  resolveNode?: typeof kubecfg.resolveNode;
  getNodeClientByName?: (nodeName: string) => unknown;
  listNodeRuns?: () => readonly unknown[];
}

type RunExposeWithDeps = (args: string[], deps?: ExposeDeps) => Promise<number>;
const runExposeWithDeps = runExpose as unknown as RunExposeWithDeps;

const EXPOSE_ARGS = ["fake-org/fake-model.gguf", "--node", "gpu1", "--name", "x519"];

let tmp = "";
let stdoutText = "";
let stderrText = "";
const originalEnv = { ...process.env };
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-expose-inert-"));
  stdoutText = "";
  stderrText = "";
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  mkdirSync(process.env["LLAMACTL_WORKLOADS_DIR"], { recursive: true });
  mkdirSync(process.env["LOCAL_AI_RUNTIME_DIR"], { recursive: true });
  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
});

afterEach(() => {
  process.stdout.write = originalStdoutWrite;
  process.stderr.write = originalStderrWrite;
  process.env = { ...originalEnv };
  rmSync(tmp, { recursive: true, force: true });
});

function nodeRunFixture(
  name: string,
  node: string,
  opts: { memoryGiB?: number; safetyMarginRatio?: number } = {},
): NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name, labels: {} },
    spec: {
      node,
      infra: [],
      ...(opts.memoryGiB !== undefined ? { budget: { memoryGiB: opts.memoryGiB } } : {}),
      ...(opts.safetyMarginRatio !== undefined
        ? { residency: { safetyMarginRatio: opts.safetyMarginRatio } }
        : {}),
    },
  } as unknown as NodeRun;
}

function startedExposeResult(): ApplyResult {
  return {
    action: "started",
    statusSection: {
      phase: "Running",
      serverPid: 1234,
      endpoint: "http://127.0.0.1:8080",
      lastTransitionTime: "2026-05-13T00:00:00.000Z",
      conditions: [],
    },
  };
}

function exposeDeps(
  nodeRuns: readonly unknown[],
  applyOne?: NonNullable<ExposeDeps["applyOne"]>,
): ExposeDeps {
  return {
    listNodeRuns: () => nodeRuns,
    applyOne: applyOne ?? ((): Promise<ApplyResult> => Promise.resolve(startedExposeResult())),
    saveWorkload: () => join(tmp, "x519.yaml"),
    getNodeClientByName: (): never => {
      throw new Error("no client");
    },
  };
}

async function runExposeCapture(
  args: string[],
  nodeRuns: readonly unknown[],
  applyOne?: NonNullable<ExposeDeps["applyOne"]>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  stdoutText = "";
  stderrText = "";
  const code = await runExposeWithDeps(args, exposeDeps(nodeRuns, applyOne));
  return { code, stdout: stdoutText, stderr: stderrText };
}

function requiredInertWarning(nodeRun: NodeRun): string {
  const warning = nodeRunInertKnobWarnings(nodeRun)[0];
  if (warning === undefined) throw new Error("test fixture must be inert");
  return warning;
}

function requiredScopeWarning(nodeRun: NodeRun): string {
  const warning = nodeRunKnobScopeMismatch(nodeRun);
  if (warning === null) throw new Error("test fixture must be mis-scoped");
  return warning;
}

const INERT = requiredInertWarning(
  nodeRunFixture("gpu1", "gpu1", { memoryGiB: 24, safetyMarginRatio: 0.5 }),
);
const SCOPE = requiredScopeWarning(nodeRunFixture("gpu1-tuning", "gpu1", { memoryGiB: 24 }));
const INERT_LINE = `expose: warning: ${INERT}`;
const SCOPE_LINE = `expose: warning: ${SCOPE}`;

describe("llamactl expose NodeRun inert-knob warnings (#519)", () => {
  test("I1: expose prints the inert-knob warning without changing human stdout", async () => {
    const nodeRuns = [nodeRunFixture("gpu1", "gpu1", { memoryGiB: 24, safetyMarginRatio: 0.5 })];
    const warned = await runExposeCapture(EXPOSE_ARGS, nodeRuns);
    const clean = await runExposeCapture(EXPOSE_ARGS, []);

    expect(warned.code).toBe(0);
    expect(warned.stderr).toContain(INERT_LINE);
    expect(warned.stdout).toBe(clean.stdout);
  });

  test("I2: expose --json keeps stdout identical and prints the inert warning", async () => {
    const args = [...EXPOSE_ARGS, "--json"];
    const nodeRuns = [nodeRunFixture("gpu1", "gpu1", { memoryGiB: 24, safetyMarginRatio: 0.5 })];
    const warned = await runExposeCapture(args, nodeRuns);
    const clean = await runExposeCapture(args, []);

    expect(warned.code).toBe(0);
    expect(JSON.parse(warned.stdout)).toEqual(JSON.parse(clean.stdout));
    expect(warned.stderr).toContain(INERT_LINE);
  });

  test("I3: scope and inert warnings precede admission, scope first", async () => {
    const nodeRuns = [
      nodeRunFixture("gpu1-tuning", "gpu1", { memoryGiB: 24 }),
      nodeRunFixture("gpu1", "gpu1", { memoryGiB: 24, safetyMarginRatio: 0.5 }),
    ];
    let applyStderrSnapshot = "";
    const snapshotApply = (): Promise<ApplyResult> => {
      applyStderrSnapshot = stderrText;
      return Promise.resolve(startedExposeResult());
    };

    const code = await runExposeWithDeps(EXPOSE_ARGS, exposeDeps(nodeRuns, snapshotApply));

    expect(code).toBe(0);
    expect(applyStderrSnapshot).toContain(SCOPE_LINE);
    expect(applyStderrSnapshot).toContain(INERT_LINE);
    const snapshotScope = applyStderrSnapshot.indexOf(SCOPE_LINE);
    const snapshotInert = applyStderrSnapshot.indexOf(INERT_LINE);
    expect(snapshotScope !== -1 && snapshotInert !== -1 && snapshotScope < snapshotInert).toBe(
      true,
    );

    stdoutText = "";
    stderrText = "";
    const refusingApply = (): Promise<ApplyResult> =>
      Promise.resolve({
        ...startedExposeResult(),
        error: "admission refused: over-budget",
      });
    const refusalCode = await runExposeWithDeps(EXPOSE_ARGS, exposeDeps(nodeRuns, refusingApply));

    expect(refusalCode).toBe(1);
    expect(stderrText).toContain(SCOPE_LINE);
    expect(stderrText).toContain(INERT_LINE);
    expect(stderrText).toContain("expose: admission refused: over-budget");
    const scopeIndex = stderrText.indexOf(SCOPE_LINE);
    const inertIndex = stderrText.indexOf(INERT_LINE);
    const refusalIndex = stderrText.indexOf("expose: admission refused: over-budget");
    expect(
      scopeIndex !== -1 &&
        inertIndex !== -1 &&
        refusalIndex !== -1 &&
        scopeIndex < refusalIndex &&
        inertIndex < refusalIndex,
    ).toBe(true);
  });

  test("G1: partial and other-node inert fixtures print no expose warning", async () => {
    const fixtures = [
      [nodeRunFixture("gpu1", "gpu1", { memoryGiB: 24 })],
      [nodeRunFixture("gpu1", "gpu1", { safetyMarginRatio: 0.5 })],
      [nodeRunFixture("gpu3", "gpu3", { memoryGiB: 24, safetyMarginRatio: 0.5 })],
    ];

    for (const nodeRuns of fixtures) {
      const { code, stderr } = await runExposeCapture(EXPOSE_ARGS, nodeRuns);

      expect(code).toBe(0);
      expect(stderr).not.toContain("warning");
    }
  });

  test("G2: a throwing NodeRun listing leaves expose output exact with no warning", async () => {
    const clean = await runExposeCapture(EXPOSE_ARGS, []);
    stdoutText = "";
    stderrText = "";
    const code = await runExposeWithDeps(EXPOSE_ARGS, {
      ...exposeDeps([]),
      listNodeRuns: (): never => {
        throw new Error("noderun listing failed");
      },
    });

    expect(code).toBe(clean.code);
    expect(code).toBe(0);
    expect(stdoutText).toBe(clean.stdout);
    expect(stderrText).not.toContain("warning:");
  });
});
