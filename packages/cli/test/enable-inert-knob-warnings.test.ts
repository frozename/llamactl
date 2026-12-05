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
  nodeRunInertKnobWarnings,
  nodeRunKnobScopeMismatch,
} from "../../remote/src/workload/noderun-schema.js";
import { parseWorkload, saveWorkload } from "../../remote/src/workload/store.js";
import { runEnable } from "../src/commands/enable.js";
import { type SetEnabledDeps, setWorkloadEnabledWithDeps } from "../src/commands/setEnabled.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

// Part of #519: enable must surface inert NodeRun budget/residency knob pairs
// without changing admission, stdout, or the exit code.

let tmp = "";
let workloadsDir = "";
let stdoutText = "";
let stderrText = "";
const originalEnv = { ...process.env };
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-enable-inert-knob-"));
  workloadsDir = join(tmp, "workloads");
  stdoutText = "";
  stderrText = "";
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
      return Promise.resolve(applyResultForEnabled(manifest.spec.enabled));
    },
    applyOneModelHost: (manifest: ModelHostManifest): Promise<ApplyManifestOutcome> => {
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

function requiredScopeWarning(nodeRun: NodeRun): string {
  const warning = nodeRunKnobScopeMismatch(nodeRun);
  if (warning === null) throw new Error("test fixture must be mis-scoped");
  return warning;
}

const INERT_GPU1 = nodeRunFixture("gpu1", "gpu1", {
  memoryGiB: 24,
  safetyMarginRatio: 0.5,
});

function resultWarnings(result: unknown): string[] | undefined {
  return (result as { warnings?: string[] }).warnings;
}

function enableDeps(nodeRuns: NodeRun[]): SetEnabledDeps {
  return {
    ...deps(),
    listNodeRuns: () => nodeRuns,
  };
}

describe("llamactl enable NodeRun inert-knob warnings (#519)", () => {
  test("precondition: the inert gpu1 fixture has one inert-knob warning", () => {
    expect(nodeRunInertKnobWarnings(INERT_GPU1)).toHaveLength(1);
  });

  test("I1: enabling a ModelRun returns the inert-knob warnings", async () => {
    saveWorkload(makeManifest(false), workloadsDir);

    const result = await setWorkloadEnabledWithDeps("gemma-qa", true, enableDeps([INERT_GPU1]));

    expect(result.code).toBe(0);
    expect(result.message).toBe("enabled modelrun/gemma-qa\n");
    expect((result as { warnings?: string[] }).warnings).toEqual(
      nodeRunInertKnobWarnings(INERT_GPU1),
    );
  });

  test("I2: enabling a ModelHost returns the inert-knob warnings", async () => {
    saveModelHost(parseModelHost(makeModelHostManifest(false)), workloadsDir);

    const result = await setWorkloadEnabledWithDeps("mlx-host", true, enableDeps([INERT_GPU1]));

    expect(result.code).toBe(0);
    expect(result.message).toBe("enabled modelhost/mlx-host\n");
    expect((result as { warnings?: string[] }).warnings).toEqual(
      nodeRunInertKnobWarnings(INERT_GPU1),
    );
  });

  test("I3: scope warnings precede inert warnings for the selected NodeRun", async () => {
    const MIS = nodeRunFixture("gpu1", "gpu2", { memoryGiB: 24, safetyMarginRatio: 0.5 });
    const other = nodeRunFixture("gpu3", "gpu3", { memoryGiB: 8, safetyMarginRatio: 0.6 });
    saveWorkload(makeManifest(false), workloadsDir);

    const result = await setWorkloadEnabledWithDeps("gemma-qa", true, enableDeps([MIS, other]));

    expect(result.code).toBe(0);
    expect(resultWarnings(result)).toEqual([
      requiredScopeWarning(MIS),
      ...nodeRunInertKnobWarnings(MIS),
    ]);
  });

  test("I4: a failed ModelRun enable still returns the inert-knob warnings", async () => {
    saveWorkload(makeManifest(false), workloadsDir);
    const testDeps = {
      ...enableDeps([INERT_GPU1]),
      applyOne: () =>
        Promise.resolve({
          ...applyResultForEnabled(true),
          error: "boom",
        }),
    } as unknown as SetEnabledDeps;

    const result = await setWorkloadEnabledWithDeps("gemma-qa", true, testDeps);

    expect(result.code).toBe(1);
    expect(resultWarnings(result)).toEqual(nodeRunInertKnobWarnings(INERT_GPU1));
  });

  test("I5: the enable CLI prints the inert-knob warning to stderr", async () => {
    saveWorkload(makeManifest(false), workloadsDir);

    const code = await runEnable(["gemma-qa"], {
      setWorkloadEnabled: (name, enabled) =>
        setWorkloadEnabledWithDeps(name, enabled, enableDeps([INERT_GPU1])),
    });

    expect(code).toBe(0);
    expect(stdoutText).toBe("enabled modelrun/gemma-qa\n");
    expect(stderrText).toBe(
      nodeRunInertKnobWarnings(INERT_GPU1)
        .map((warning) => `enable: warning: ${warning}\n`)
        .join(""),
    );
  });

  test("G1: disable carries no warnings key", async () => {
    saveWorkload(makeManifest(true), workloadsDir);

    const result = await setWorkloadEnabledWithDeps("gemma-qa", false, enableDeps([INERT_GPU1]));

    expect(result.code).toBe(0);
    expect("warnings" in result).toBe(false);
  });

  test("G2: enabling a gateway ModelRun carries no warnings key", async () => {
    saveWorkload(makeManifest(false, true), workloadsDir);

    const result = await setWorkloadEnabledWithDeps("gemma-qa", true, enableDeps([INERT_GPU1]));

    expect(result.code).toBe(0);
    expect("warnings" in result).toBe(false);
  });

  test("G3: budget-only and ratio-only NodeRuns leave the enable result exact", async () => {
    for (const nodeRun of [
      nodeRunFixture("gpu1", "gpu1", { safetyMarginRatio: 0.5 }),
      nodeRunFixture("gpu1", "gpu1", { memoryGiB: 24 }),
    ]) {
      saveWorkload(makeManifest(false), workloadsDir);

      const result = await setWorkloadEnabledWithDeps("gemma-qa", true, enableDeps([nodeRun]));

      expect(result).toEqual({ code: 0, message: "enabled modelrun/gemma-qa\n" });
      expect("warnings" in result).toBe(false);
    }
  });

  test("G4: warning projection is lazy and shares one NodeRun listing", async () => {
    saveWorkload(makeManifest(false), workloadsDir);
    let listCalls = 0;
    const testDeps = {
      ...deps(),
      listNodeRuns: () => {
        listCalls++;
        return [INERT_GPU1];
      },
      applyOne: (manifest: ModelRun) =>
        Promise.resolve(applyResultForEnabled(manifest.spec.enabled)),
    } as unknown as SetEnabledDeps;

    const result = await setWorkloadEnabledWithDeps("gemma-qa", true, testDeps);

    expect(result.code).toBe(0);
    expect(listCalls).toBe(0);
    void result.warnings;
    expect(listCalls).toBe(1);
  });

  test("G5: a throwing NodeRun listing leaves no warnings key or stderr warning", async () => {
    const throwingDeps = {
      ...deps(),
      listNodeRuns: (): never => {
        throw new Error("noderun listing failed");
      },
    } as unknown as SetEnabledDeps;
    saveWorkload(makeManifest(false), workloadsDir);

    const result = await setWorkloadEnabledWithDeps("gemma-qa", true, throwingDeps);

    expect(result.code).toBe(0);
    expect("warnings" in result).toBe(false);

    saveWorkload(makeManifest(false), workloadsDir);
    stdoutText = "";
    stderrText = "";
    const code = await runEnable(["gemma-qa"], {
      setWorkloadEnabled: (name, enabled) =>
        setWorkloadEnabledWithDeps(name, enabled, throwingDeps),
    });

    expect(code).toBe(0);
    expect(stderrText).not.toContain("warning:");
  });
});
