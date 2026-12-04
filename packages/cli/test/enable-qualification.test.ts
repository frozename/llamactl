// Part of #518
import { qualificationOverrides } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ApplyManifestOutcome, ApplyResult } from "../../remote/src/workload/apply.js";
import type { ModelHostManifest } from "../../remote/src/workload/modelhost-schema.js";
import type { ModelRun } from "../../remote/src/workload/schema.js";

import { parseModelHost, saveModelHost } from "../../remote/src/workload/modelhost-store.js";
import { parseWorkload, saveWorkload } from "../../remote/src/workload/store.js";
import { runEnable } from "../src/commands/enable.js";
import { type SetEnabledDeps, setWorkloadEnabledWithDeps } from "../src/commands/setEnabled.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "fake-org/fake-model.gguf";

type QualificationAction = "pin" | "applied";
type QualificationStage = "experimental" | "degraded" | "candidate" | "validated" | "production";

let tmp = "";
let workloadsDir = "";
let stdoutText = "";
let stderrText = "";
const originalEnv = { ...process.env };
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-enable-518-"));
  workloadsDir = join(tmp, "workloads");
  stdoutText = "";
  stderrText = "";
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = workloadsDir;
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = join(tmp, "qualification-overrides.tsv");
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmp, "curated-models.tsv");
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

function modelRunYaml(name: string, rel: string, enabled: boolean): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelRun",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    "  node: gpu1",
    `  enabled: ${enabled ? "true" : "false"}`,
    "  target:",
    "    kind: rel",
    `    value: ${rel}`,
    "  restartPolicy: Always",
    "",
  ].join("\n");
}

function saveModelRunFixture(name: string, rel: string, enabled = false): void {
  saveWorkload(parseWorkload(modelRunYaml(name, rel, enabled)), workloadsDir);
}

function saveGlmRun(enabled = false): void {
  saveModelRunFixture("glm-run", GLM, enabled);
}

function modelHostYaml(enabled = false): string {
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
    `    - rel: ${PLAIN}`,
    "  resources:",
    "    expectedMemoryGiB: 12",
    "  extraArgs: []",
    "  timeoutSeconds: 60",
    "",
  ].join("\n");
}

function saveMlxHost(enabled = false): void {
  saveModelHost(parseModelHost(modelHostYaml(enabled)), workloadsDir);
}

function applyResultForEnabled(enabled: boolean): ApplyResult {
  return {
    action: enabled ? "started" : "unchanged",
    statusSection: {
      phase: enabled ? "Running" : "Stopped",
      endpoint: enabled ? "http://127.0.0.1:8080" : null,
      serverPid: enabled ? 1234 : null,
      lastTransitionTime: "2026-12-02T00:00:00.000Z",
      conditions: [],
    },
  };
}

function deps(opts: { applyError?: string } = {}): SetEnabledDeps {
  return {
    loadWorkloadByName: (name: string) => {
      return parseWorkload(readFileSync(join(workloadsDir, `${name}.yaml`), "utf8"));
    },
    saveWorkload: (manifest: ModelRun) => saveWorkload(manifest, workloadsDir),
    loadModelHostByName: (name: string) => {
      return parseModelHost(readFileSync(join(workloadsDir, `${name}.yaml`), "utf8"));
    },
    saveModelHost: (manifest: ModelHostManifest) => saveModelHost(manifest, workloadsDir),
    loadConfig: () => ({ currentContext: "default", contexts: [], clusters: [], users: [] }),
    resolveNode: (_cfg: unknown, node: string) => ({ node: { endpoint: `https://${node}` } }),
    getNodeClientByName: () => ({}),
    listNodeRuns: () => [],
    applyOne: (manifest: ModelRun) => {
      return Promise.resolve({
        ...applyResultForEnabled(manifest.spec.enabled),
        ...(opts.applyError === undefined ? {} : { error: opts.applyError }),
      });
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

function writeStage(rel: string, action: QualificationAction, stage: QualificationStage): void {
  qualificationOverrides.writeQualificationOverride(join(tmp, "qualification-overrides.tsv"), {
    rel,
    action,
    stage,
    author: "t",
    reason: "t",
  });
}

function qualificationStageOf(result: unknown): string | undefined {
  return (result as { qualificationStage?: string }).qualificationStage;
}

describe("llamactl enable qualification flags (#518)", () => {
  test("R1: direct ModelRun enable returns the catalog qualification stage", async () => {
    saveGlmRun();

    const result = await setWorkloadEnabledWithDeps("glm-run", true, deps());

    expect(result.code).toBe(0);
    expect(result.message).toBe("enabled modelrun/glm-run\n");
    expect(qualificationStageOf(result)).toBe("experimental");
  });

  test("R2: direct ModelHost enable returns the first hosted model's pinned stage", async () => {
    writeStage(PLAIN, "pin", "degraded");
    saveMlxHost();

    const result = await setWorkloadEnabledWithDeps("mlx-host", true, deps());

    expect(result.code).toBe(0);
    expect(result.message).toBe("enabled modelhost/mlx-host\n");
    expect(qualificationStageOf(result)).toBe("degraded");
  });

  test("R3: enable prints a catalog-experimental ModelRun qualification line", async () => {
    saveGlmRun();

    const code = await runEnable(["glm-run"], {
      setWorkloadEnabled: (name, enabled) => setWorkloadEnabledWithDeps(name, enabled, deps()),
    });

    expect(code).toBe(0);
    expect(stdoutText).toBe(
      "enabled modelrun/glm-run\n  qualification: experimental (served only on an exact model pin)\n",
    );
    expect(stderrText).toBe("");
  });

  test("R4: enable prints an injected degraded ModelHost qualification line", async () => {
    const code = await runEnable(["mlx-host"], {
      setWorkloadEnabled: (() =>
        Promise.resolve({
          code: 0,
          message: "enabled modelhost/mlx-host\n",
          qualificationStage: "degraded",
        })) as never,
    });

    expect(code).toBe(0);
    expect(stdoutText).toBe(
      "enabled modelhost/mlx-host\n  qualification: degraded (served but ranked behind healthy routes)\n",
    );
    expect(stderrText).toBe("");
  });

  test("G1: a validated pin keeps the direct enable result keys exact", async () => {
    writeStage(GLM, "pin", "validated");
    saveGlmRun();

    const result = await setWorkloadEnabledWithDeps("glm-run", true, deps());

    expect(result.code).toBe(0);
    expect(Object.keys(result).sort()).toEqual(["code", "message"]);
  });

  test("G2: disabling a ModelRun never carries a qualification stage", async () => {
    saveGlmRun(true);

    const result = await setWorkloadEnabledWithDeps("glm-run", false, deps());

    expect(result.code).toBe(0);
    expect(result.message).toBe("disabled modelrun/glm-run\n");
    expect("qualificationStage" in result).toBe(false);
  });

  test("G3: a failed enable carries and prints no qualification stage", async () => {
    saveGlmRun();

    const result = await setWorkloadEnabledWithDeps("glm-run", true, deps({ applyError: "boom" }));

    expect(result.code).toBe(1);
    expect("qualificationStage" in result).toBe(false);

    stdoutText = "";
    stderrText = "";
    const code = await runEnable(["glm-run"], {
      setWorkloadEnabled: (name, enabled) =>
        setWorkloadEnabledWithDeps(name, enabled, deps({ applyError: "boom" })),
    });

    expect(code).toBe(1);
    expect(stdoutText).toBe("");
    expect(stderrText).not.toContain("qualification");
  });

  test("G4: an injected failure never prints the qualification line", async () => {
    const code = await runEnable(["glm-run"], {
      setWorkloadEnabled: (() =>
        Promise.resolve({
          code: 1,
          message: "enable: boom\n",
          qualificationStage: "experimental",
        })) as never,
    });

    expect(code).toBe(1);
    expect(stdoutText).toBe("");
    expect(stderrText).toBe("enable: boom\n");
  });

  test("G5: an unstaged plain rel keeps the direct enable result exact", async () => {
    saveModelRunFixture("plain-run", PLAIN);

    const result = await setWorkloadEnabledWithDeps("plain-run", true, deps());

    expect(result).toEqual({ code: 0, message: "enabled modelrun/plain-run\n" });
  });

  test("G6: warnings stay on stderr before a successful qualified result", async () => {
    const code = await runEnable(["x"], {
      setWorkloadEnabled: (() =>
        Promise.resolve({
          code: 0,
          message: "enabled modelrun/x\n",
          warnings: ["W1"],
          qualificationStage: "experimental",
        })) as never,
    });

    expect(code).toBe(0);
    expect(stderrText).toBe("enable: warning: W1\n");
    expect(stdoutText).toBe(
      "enabled modelrun/x\n  qualification: experimental (served only on an exact model pin)\n",
    );
  });

  test("G7: a throwing catalog read leaves the enable result exact and unflagged", async () => {
    saveGlmRun();
    let reads = 0;
    const throwingDeps = (): SetEnabledDeps => ({
      ...deps(),
      catalogQualificationStages: (): never => {
        reads += 1;
        throw new Error("catalog unreadable");
      },
    });

    const result = await setWorkloadEnabledWithDeps("glm-run", true, throwingDeps());

    expect(reads).toBe(1);
    expect(result).toEqual({ code: 0, message: "enabled modelrun/glm-run\n" });
    expect(Object.keys(result).sort()).toEqual(["code", "message"]);

    saveGlmRun();
    const code = await runEnable(["glm-run"], {
      setWorkloadEnabled: (name, enabled) =>
        setWorkloadEnabledWithDeps(name, enabled, throwingDeps()),
    });

    expect(reads).toBe(2);
    expect(code).toBe(0);
    expect(stdoutText).toBe("enabled modelrun/glm-run\n");
    expect(stderrText).toBe("");
  });
});
