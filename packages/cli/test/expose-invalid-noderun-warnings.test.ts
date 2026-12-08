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
import {
  type InvalidNodeRunFile,
  invalidNodeRunWarning,
  listInvalidNodeRuns,
} from "../../remote/src/workload/noderun-store.js";
import { runExpose } from "../src/commands/expose.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

// Part of #519: expose must surface NodeRun files that fail validation
// (invalid residency/budget knobs) as `expose: warning:` lines without
// changing admission, stdout, or the exit code. Invalid files live only on
// disk in LLAMACTL_WORKLOADS_DIR: `listInvalidNodeRuns` reads that dir at call
// time, so there is no deps seam and ExposeDeps stays as-is.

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
let workloadsDir = "";
let stdoutText = "";
let stderrText = "";
const originalEnv = { ...process.env };
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-expose-invalid-"));
  stdoutText = "";
  stderrText = "";
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
  workloadsDir = join(tmp, "workloads");
  process.env["LLAMACTL_WORKLOADS_DIR"] = workloadsDir;
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  mkdirSync(workloadsDir, { recursive: true });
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

function writeWorkloadFile(entry: string, body: string): void {
  writeFileSync(join(workloadsDir, entry), body);
}

// Expected line comes from the same store report the fix must print, never a
// hand-written copy of the text.
function expectedInvalidLine(entry: string): string {
  const found: InvalidNodeRunFile | undefined = listInvalidNodeRuns(workloadsDir).find(
    (item) => item.file === entry,
  );
  if (found === undefined) throw new Error(`fixture ${entry} must fail validation`);
  return `expose: warning: ${invalidNodeRunWarning(found)}`;
}

const INVALID_GPU1 = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: gpu1
spec:
  node: gpu1
  residency:
    safetyMarginRatio: 1.5
`;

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

describe("llamactl expose invalid NodeRun warnings (#519)", () => {
  test("V1: an invalid gpu1.yaml on disk warns on stderr without changing human stdout", async () => {
    const clean = await runExposeCapture(EXPOSE_ARGS, []);
    writeWorkloadFile("gpu1.yaml", INVALID_GPU1);
    const warned = await runExposeCapture(EXPOSE_ARGS, []);

    expect(warned.code).toBe(0);
    expect(warned.stderr).toContain(expectedInvalidLine("gpu1.yaml"));
    expect(warned.stdout).toBe(clean.stdout);
  });

  test("V2: expose --json keeps stdout identical and prints the invalid-file warning", async () => {
    const args = [...EXPOSE_ARGS, "--json"];
    const clean = await runExposeCapture(args, []);
    writeWorkloadFile("gpu1.yaml", INVALID_GPU1);
    const warned = await runExposeCapture(args, []);

    expect(warned.code).toBe(0);
    expect(JSON.parse(warned.stdout)).toEqual(JSON.parse(clean.stdout));
    expect(warned.stderr).toContain(expectedInvalidLine("gpu1.yaml"));
  });

  test("V3: an invalid file matching by <node>.yaml warns even when metadata.name differs", async () => {
    writeWorkloadFile(
      "gpu1.yaml",
      `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: GPU_1
spec:
  residency:
    safetyMarginRatio: 1.5
`,
    );
    const { code, stderr, stdout } = await runExposeCapture(EXPOSE_ARGS, []);

    expect(code).toBe(0);
    expect(stderr).toContain(expectedInvalidLine("gpu1.yaml"));
    expect(stdout).not.toBe("");
  });

  test("V4: scope, invalid and inert lines precede admission, scope first", async () => {
    const nodeRuns = [
      nodeRunFixture("gpu1-tuning", "gpu1", { memoryGiB: 24 }),
      nodeRunFixture("gpu1", "gpu1", { memoryGiB: 24, safetyMarginRatio: 0.5 }),
    ];
    writeWorkloadFile(
      "gpu1-extra.yaml",
      `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: gpu1-extra
spec:
  node: gpu1
  residency:
    safetyMarginRatio: 1.5
`,
    );
    const invalidLine = expectedInvalidLine("gpu1-extra.yaml");

    let applyStderrSnapshot = "";
    const snapshotApply = (): Promise<ApplyResult> => {
      applyStderrSnapshot = stderrText;
      return Promise.resolve(startedExposeResult());
    };
    const code = await runExposeWithDeps(EXPOSE_ARGS, exposeDeps(nodeRuns, snapshotApply));

    expect(code).toBe(0);
    const snapshotScope = applyStderrSnapshot.indexOf(SCOPE_LINE);
    const snapshotInvalid = applyStderrSnapshot.indexOf(invalidLine);
    const snapshotInert = applyStderrSnapshot.indexOf(INERT_LINE);
    expect(snapshotScope !== -1 && snapshotInvalid !== -1 && snapshotInert !== -1).toBe(true);
    expect(snapshotScope < snapshotInvalid && snapshotInvalid < snapshotInert).toBe(true);

    stdoutText = "";
    stderrText = "";
    const refusingApply = (): Promise<ApplyResult> =>
      Promise.resolve({
        ...startedExposeResult(),
        error: "admission refused: over-budget",
      });
    const refusalCode = await runExposeWithDeps(EXPOSE_ARGS, exposeDeps(nodeRuns, refusingApply));

    expect(refusalCode).toBe(1);
    const refusalLine = "expose: admission refused: over-budget";
    const scopeIndex = stderrText.indexOf(SCOPE_LINE);
    const invalidIndex = stderrText.indexOf(invalidLine);
    const inertIndex = stderrText.indexOf(INERT_LINE);
    const refusalIndex = stderrText.indexOf(refusalLine);
    expect(
      scopeIndex !== -1 &&
        invalidIndex !== -1 &&
        inertIndex !== -1 &&
        refusalIndex !== -1 &&
        scopeIndex < refusalIndex &&
        invalidIndex < refusalIndex &&
        inertIndex < refusalIndex,
    ).toBe(true);
  });

  test("V5: expose --help documents the invalid-file warning", async () => {
    stdoutText = "";
    stderrText = "";
    const code = await runExposeWithDeps(["--help"]);

    expect(code).toBe(0);
    expect(stdoutText).toContain("failed validation");
    expect(stdoutText).toContain("expose: warning:");
  });

  test("G1: an invalid file for another node prints no warning and keeps stdout identical", async () => {
    const clean = await runExposeCapture(EXPOSE_ARGS, []);
    writeWorkloadFile(
      "gpu3.yaml",
      `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: gpu3
spec:
  node: gpu3
  residency:
    safetyMarginRatio: 1.5
`,
    );
    const other = await runExposeCapture(EXPOSE_ARGS, []);

    expect(other.code).toBe(0);
    expect(other.stderr).not.toContain("warning:");
    expect(other.stdout).toBe(clean.stdout);
  });

  test("G2: a gpu1.yaml that is not YAML prints no warning", async () => {
    const clean = await runExposeCapture(EXPOSE_ARGS, []);
    writeWorkloadFile("gpu1.yaml", "key: [unclosed");
    const broken = await runExposeCapture(EXPOSE_ARGS, []);

    expect(broken.code).toBe(0);
    expect(broken.stderr).not.toContain("warning:");
    expect(broken.stdout).toBe(clean.stdout);
  });

  test("G3: a throwing NodeRun listing with an invalid file on disk prints no warning", async () => {
    const clean = await runExposeCapture(EXPOSE_ARGS, []);
    writeWorkloadFile("gpu1.yaml", INVALID_GPU1);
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
