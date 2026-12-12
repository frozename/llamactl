import type { config as kubecfg, workloadApply, workloadStore } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import type { ApplyManifestOutcome, ApplyResult } from "../../remote/src/workload/apply.js";
import type { ModelHostManifest } from "../../remote/src/workload/modelhost-schema.js";
import type { ModelRun } from "../../remote/src/workload/schema.js";

import { parseModelHost, saveModelHost } from "../../remote/src/workload/modelhost-store.js";
import {
  type NodeRun,
  nodeRunKnobScopeMismatch,
} from "../../remote/src/workload/noderun-schema.js";
import { parseWorkload, saveWorkload } from "../../remote/src/workload/store.js";
import { runEnable } from "../src/commands/enable.js";
import { runExpose } from "../src/commands/expose.js";
import { type SetEnabledDeps, setWorkloadEnabledWithDeps } from "../src/commands/setEnabled.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

// Part of #519: enable and expose must surface mis-scoped NodeRun budget and
// residency knobs without changing admission, stdout, or the exit code.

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

type RunEnableWithDeps = (args: string[], deps?: object) => Promise<number>;
const runEnableWithDeps: RunEnableWithDeps = runEnable;

const EXPOSE_ARGS = ["fake-org/fake-model.gguf", "--node", "gpu1", "--name", "x519"];

let tmp = "";
let workloadsDir = "";
let stdoutText = "";
let stderrText = "";
let applyCalls = 0;
const originalEnv = { ...process.env };
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-enable-expose-scope-"));
  workloadsDir = join(tmp, "workloads");
  stdoutText = "";
  stderrText = "";
  applyCalls = 0;
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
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

function makeManifest(enabled = true, gateway = false): ModelRun {
  return parseWorkload(
    [
      "apiVersion: llamactl/v1",
      "kind: ModelRun",
      "metadata:",
      "  name: gemma-qa",
      "spec:",
      "  node: gpu1",
      `  enabled: ${enabled ? "true" : "false"}`,
      ...(gateway ? ["  gateway: true"] : []),
      "  target:",
      "    kind: rel",
      "    value: fake-org/fake-model.gguf",
      "  restartPolicy: Always",
      "",
    ].join("\n"),
  );
}

function makeModelHostManifest(enabled = true): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelHost",
    "metadata:",
    "  name: mlx-host",
    "spec:",
    `  enabled: ${enabled ? "true" : "false"}`,
    "  node: gpu1",
    "  engine: omlx",
    "  binary: /tmp/omlx",
    "  endpoint:",
    "    host: 127.0.0.1",
    "    port: 8094",
    "  hostedModels:",
    "    - rel: mlx-community/Qwen3-8B-MLX-4bit",
    "  resources:",
    "    expectedMemoryGiB: 12",
    "  extraArgs: []",
    "  timeoutSeconds: 60",
    "",
  ].join("\n");
}

function applyResultForEnabled(enabled: boolean): ApplyResult {
  return {
    action: enabled ? "started" : "unchanged",
    statusSection: {
      phase: enabled ? "Running" : "Stopped",
      endpoint: enabled ? "http://127.0.0.1:8080" : null,
      serverPid: enabled ? 1234 : null,
      lastTransitionTime: "2026-05-13T00:00:00.000Z",
      conditions: [],
    },
  };
}

function deps(): SetEnabledDeps {
  return {
    loadWorkloadByName: (name: string) => {
      return parseYaml(readFileSync(join(workloadsDir, `${name}.yaml`), "utf8")) as ModelRun;
    },
    saveWorkload: (manifest: ModelRun) => saveWorkload(manifest, workloadsDir),
    loadModelHostByName: (name: string) => {
      return parseModelHost(readFileSync(join(workloadsDir, `${name}.yaml`), "utf8"));
    },
    saveModelHost: (manifest: ModelHostManifest) => saveModelHost(manifest, workloadsDir),
    loadConfig: () => ({ currentContext: "default", contexts: [], clusters: [], users: [] }),
    resolveNode: (_cfg: unknown, node: string) => ({ node: { endpoint: `https://${node}` } }),
    getNodeClientByName: () => ({}),
    applyOne: (manifest: ModelRun) => {
      applyCalls++;
      return Promise.resolve(applyResultForEnabled(manifest.spec.enabled));
    },
    applyOneModelHost: (manifest: ModelHostManifest): Promise<ApplyManifestOutcome> => {
      applyCalls++;
      return Promise.resolve({
        ok: true,
        kind: "ModelHost",
        manifest,
        pid: 1234,
        endpoint: "http://127.0.0.1:8094",
      });
    },
  } as unknown as SetEnabledDeps;
}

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

function allNodeRunFixtures(): NodeRun[] {
  return [
    nodeRunFixture("gpu1-tuning", "gpu1", { memoryGiB: 24 }),
    nodeRunFixture("gpu1", "gpu2", { safetyMarginRatio: 0.5 }),
    nodeRunFixture("gpu3", "gpu3", { memoryGiB: 24 }),
    nodeRunFixture("gpu1-infra", "gpu1"),
  ];
}

function inertNodeRunFixtures(): NodeRun[] {
  return [nodeRunFixture("gpu3", "gpu3", { memoryGiB: 24 }), nodeRunFixture("gpu1-infra", "gpu1")];
}

function requiredScopeWarning(nodeRun: NodeRun): string {
  const warning = nodeRunKnobScopeMismatch(nodeRun);
  if (warning === null) throw new Error("test fixture must be mis-scoped");
  return warning;
}

const GPU1_WARNING = requiredScopeWarning(
  nodeRunFixture("gpu1", "gpu2", { safetyMarginRatio: 0.5 }),
);
const GPU1_TUNING_WARNING = requiredScopeWarning(
  nodeRunFixture("gpu1-tuning", "gpu1", { memoryGiB: 24 }),
);
const EXPECTED_SCOPE_WARNINGS = [GPU1_WARNING, GPU1_TUNING_WARNING];

function resultWarnings(result: unknown): string[] | undefined {
  return (result as { warnings?: string[] }).warnings;
}

function enableDeps(nodeRuns: NodeRun[]): SetEnabledDeps {
  return {
    ...deps(),
    listNodeRuns: () => nodeRuns,
  };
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

describe("llamactl enable NodeRun knob-scope warnings (#519)", () => {
  test("E1: enabling a ModelRun returns sorted mis-scoped NodeRun warnings", async () => {
    saveWorkload(makeManifest(false), workloadsDir);

    const result = await setWorkloadEnabledWithDeps(
      "gemma-qa",
      true,
      enableDeps(allNodeRunFixtures()),
    );

    expect(result.code).toBe(0);
    expect(result.message).toBe("enabled modelrun/gemma-qa\n");
    expect(resultWarnings(result)).toEqual(EXPECTED_SCOPE_WARNINGS);
  });

  test("E2: a failed ModelRun enable still returns the scope warnings", async () => {
    saveWorkload(makeManifest(false), workloadsDir);
    const testDeps = {
      ...enableDeps(allNodeRunFixtures()),
      applyOne: () =>
        Promise.resolve({
          ...applyResultForEnabled(true),
          error: "boom",
        }),
    } as unknown as SetEnabledDeps;

    const result = await setWorkloadEnabledWithDeps("gemma-qa", true, testDeps);

    expect(result.code).toBe(1);
    expect(resultWarnings(result)).toEqual(EXPECTED_SCOPE_WARNINGS);
  });

  test("E3: enabling a ModelHost returns sorted mis-scoped NodeRun warnings", async () => {
    saveModelHost(parseModelHost(makeModelHostManifest(false)), workloadsDir);

    const result = await setWorkloadEnabledWithDeps(
      "mlx-host",
      true,
      enableDeps(allNodeRunFixtures()),
    );

    expect(result.code).toBe(0);
    expect(result.message).toBe("enabled modelhost/mlx-host\n");
    expect(resultWarnings(result)).toEqual(EXPECTED_SCOPE_WARNINGS);
  });

  test("G1: disabling a ModelRun returns no warnings key", async () => {
    saveWorkload(makeManifest(true), workloadsDir);

    const result = await setWorkloadEnabledWithDeps(
      "gemma-qa",
      false,
      enableDeps(allNodeRunFixtures()),
    );

    expect(result.code).toBe(0);
    expect("warnings" in result).toBe(false);
  });

  test("G2: enabling a gateway ModelRun returns no warnings key", async () => {
    saveWorkload(makeManifest(false, true), workloadsDir);

    const result = await setWorkloadEnabledWithDeps(
      "gemma-qa",
      true,
      enableDeps(allNodeRunFixtures()),
    );

    expect(result.code).toBe(0);
    expect("warnings" in result).toBe(false);
  });

  test("G3: correctly scoped and infra-only NodeRuns leave the enable result exact", async () => {
    saveWorkload(makeManifest(false), workloadsDir);

    const result = await setWorkloadEnabledWithDeps(
      "gemma-qa",
      true,
      enableDeps(inertNodeRunFixtures()),
    );

    expect(result).toEqual({ code: 0, message: "enabled modelrun/gemma-qa\n" });
  });

  test("G4: an enabled ModelRun with no warnings carries no warnings key", async () => {
    saveWorkload(makeManifest(false), workloadsDir);

    const result = await setWorkloadEnabledWithDeps(
      "gemma-qa",
      true,
      enableDeps(inertNodeRunFixtures()),
    );

    expect(result.code).toBe(0);
    expect("warnings" in result).toBe(false);
    expect(Object.keys(result)).not.toContain("warnings");
    expect(Object.keys(result).sort()).toEqual(["code", "message"]);
  });

  test("EF: a throwing NodeRun listing leaves enable output exact with no warning", async () => {
    const throwingDeps = {
      ...deps(),
      listNodeRuns: (): never => {
        throw new Error("noderun listing failed");
      },
    } as unknown as SetEnabledDeps;
    const runWith = async (
      setDeps: SetEnabledDeps,
    ): Promise<{ code: number; stdout: string; stderr: string }> => {
      saveWorkload(makeManifest(false), workloadsDir);
      stdoutText = "";
      stderrText = "";
      const code = await runEnableWithDeps(["gemma-qa"], {
        setWorkloadEnabled: (name: string, enabled: boolean) =>
          setWorkloadEnabledWithDeps(name, enabled, setDeps),
      });
      return { code, stdout: stdoutText, stderr: stderrText };
    };

    const failed = await runWith(throwingDeps);
    const clean = await runWith(enableDeps([]));

    expect(failed.code).toBe(clean.code);
    expect(failed.code).toBe(0);
    expect(failed.stdout).toBe(clean.stdout);
    expect(failed.stdout).toBe("enabled modelrun/gemma-qa\n");
    expect(failed.stderr).not.toContain("warning:");
  });

  test("R1: enable prints injected warnings to stderr after a successful enable", async () => {
    const code = await runEnableWithDeps(["gemma-qa"], {
      setWorkloadEnabled: (() =>
        Promise.resolve({
          code: 0,
          message: "enabled modelrun/gemma-qa\n",
          warnings: ["W1", "W2"],
        })) as never,
    });

    expect(code).toBe(0);
    expect(stdoutText).toBe("enabled modelrun/gemma-qa\n");
    expect(stderrText).toBe("enable: warning: W1\nenable: warning: W2\n");
  });

  test("R2: enable prints injected warnings before a failure message", async () => {
    const code = await runEnableWithDeps(["gemma-qa"], {
      setWorkloadEnabled: (() =>
        Promise.resolve({
          code: 1,
          message: "enable: boom\nenable: admission refused: over-budget\n",
          warnings: ["W1"],
        })) as never,
    });

    expect(code).toBe(1);
    expect(stdoutText).toBe("");
    expect(stderrText).toBe(
      "enable: warning: W1\nenable: boom\nenable: admission refused: over-budget\n",
    );
  });
});

describe("llamactl expose NodeRun knob-scope warnings (#519)", () => {
  test("X1: expose prints sorted warnings without changing human stdout", async () => {
    const warned = await runExposeCapture(EXPOSE_ARGS, allNodeRunFixtures());
    const clean = await runExposeCapture(EXPOSE_ARGS, []);

    expect(warned.code).toBe(0);
    const first = warned.stderr.indexOf(`expose: warning: ${GPU1_WARNING}`);
    const second = warned.stderr.indexOf(`expose: warning: ${GPU1_TUNING_WARNING}`);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(second);
    expect(warned.stdout.startsWith("started modelrun/x519 on node gpu1")).toBe(true);
    expect(warned.stdout).toBe(clean.stdout);
  });

  test("X2: expose --json keeps stdout identical and prints warnings to stderr", async () => {
    const args = [...EXPOSE_ARGS, "--json"];
    const warned = await runExposeCapture(args, allNodeRunFixtures());
    const clean = await runExposeCapture(args, []);

    expect(warned.code).toBe(0);
    expect(JSON.parse(warned.stdout)).toEqual(JSON.parse(clean.stdout));
    expect(warned.stderr).toContain(`expose: warning: ${GPU1_WARNING}`);
    expect(warned.stderr).toContain(`expose: warning: ${GPU1_TUNING_WARNING}`);
  });

  test("X3: expose warnings precede admission, including an admission refusal", async () => {
    let applyStderrSnapshot = "";
    const snapshotApply = (): Promise<ApplyResult> => {
      applyStderrSnapshot = stderrText;
      return Promise.resolve(startedExposeResult());
    };

    const code = await runExposeWithDeps(
      EXPOSE_ARGS,
      exposeDeps(allNodeRunFixtures(), snapshotApply),
    );

    expect(code).toBe(0);
    expect(applyStderrSnapshot).toContain(`expose: warning: ${GPU1_WARNING}`);
    expect(applyStderrSnapshot).toContain(`expose: warning: ${GPU1_TUNING_WARNING}`);

    stdoutText = "";
    stderrText = "";
    const refusingApply = (): Promise<ApplyResult> =>
      Promise.resolve({
        ...startedExposeResult(),
        error: "admission refused: over-budget",
      });
    const refusalCode = await runExposeWithDeps(
      EXPOSE_ARGS,
      exposeDeps(allNodeRunFixtures(), refusingApply),
    );

    expect(refusalCode).toBe(1);
    const firstWarning = stderrText.indexOf(`expose: warning: ${GPU1_WARNING}`);
    const secondWarning = stderrText.indexOf(`expose: warning: ${GPU1_TUNING_WARNING}`);
    const refusal = stderrText.indexOf("expose: admission refused: over-budget");
    expect(firstWarning).toBeGreaterThanOrEqual(0);
    expect(secondWarning).toBeGreaterThanOrEqual(0);
    expect(refusal).toBeGreaterThanOrEqual(0);
    expect(firstWarning).toBeLessThan(refusal);
    expect(secondWarning).toBeLessThan(refusal);
  });

  test("XF: a throwing NodeRun listing leaves expose output exact with no warning", async () => {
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

  test("XG: correctly scoped and infra-only NodeRuns print no expose warning", async () => {
    const { code, stderr } = await runExposeCapture(EXPOSE_ARGS, inertNodeRunFixtures());

    expect(code).toBe(0);
    expect(stderr).not.toContain("warning");
  });
});
