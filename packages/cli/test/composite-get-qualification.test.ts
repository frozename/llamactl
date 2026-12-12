// Part of #518
import { catalog, qualificationOverrides, workloadRuntime } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Composite } from "../../remote/src/composite/schema.js";
import type { ModelRunSpec } from "../../remote/src/workload/schema.js";

import { saveComposite } from "../../remote/src/composite/store.js";
import { runComposite } from "../src/commands/composite.js";
import { EMPTY_GLOBALS, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const REL_EXP = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const REL_DEG = "q518-degraded/model.gguf";
const REL_PROD = "q518-production/model.gguf";
const REL_NONE = "q518-unstaged/none.gguf";

const GPU_A_EXPERIMENTAL_TEXT =
  "qualification: workload/gpu-a is experimental (served only on an exact model pin)";
const GPU_A_EXPERIMENTAL_LINE = `${GPU_A_EXPERIMENTAL_TEXT}\n`;
const GPU_B_DEGRADED_TEXT =
  "qualification: workload/gpu-b is degraded (served but ranked behind healthy routes)";
const GPU_B_DEGRADED_LINE = `${GPU_B_DEGRADED_TEXT}\n`;

let tmp = "";
let compositesDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-cli-composite-get-q518-"));
  compositesDir = join(tmp, "composites");
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: tmp,
    LLAMACTL_COMPOSITES_DIR: compositesDir,
    LLAMACTL_CONFIG: join(tmp, "config"),
    LOCAL_AI_RUNTIME_DIR: tmp,
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(tmp, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "curated-models.tsv"),
  });
  setGlobals(EMPTY_GLOBALS);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  resetGlobals();
  rmSync(tmp, { recursive: true, force: true });
});

async function capture(fn: () => Promise<number>): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Preserve existing CLI/test semantics while clearing strict lint debt.
  const origOut = process.stdout.write;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Preserve existing CLI/test semantics while clearing strict lint debt.
  const origErr = process.stderr.write;
  let stdout = "";
  let stderr = "";

  process.stdout.write = (chunk: unknown): true => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };

  process.stderr.write = (chunk: unknown): true => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  try {
    const code = await fn();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function workload(node: string, target: ModelRunSpec["target"]): ModelRunSpec {
  return {
    node,
    enabled: true,
    target,
    extraArgs: [],
    workers: [],
    restartPolicy: "Always",
    timeoutSeconds: 60,
    gateway: false,
    allowExternalBind: false,
  };
}

function q518Manifest(): Composite {
  return {
    apiVersion: "llamactl/v1",
    kind: "Composite",
    metadata: { name: "q518" },
    spec: {
      services: [],
      workloads: [
        workload("gpu-a", { kind: "rel", value: REL_EXP }),
        workload("gpu-b", { kind: "rel", value: REL_DEG }),
        workload("gpu-c", { kind: "rel", value: REL_PROD }),
        workload("gpu-d", { kind: "rel", value: REL_NONE }),
        workload("gpu-e", { kind: "alias", value: REL_EXP }),
      ],
      ragNodes: [],
      gateways: [],
      pipelines: [],
      dependencies: [],
      onFailure: "rollback",
    },
  };
}

function kbStackManifest(): Composite {
  return {
    apiVersion: "llamactl/v1",
    kind: "Composite",
    metadata: { name: "kb-stack" },
    spec: {
      services: [
        {
          kind: "chroma",
          name: "chroma-1",
          node: "local",
          runtime: "docker",
          port: 8001,
          image: { repository: "chromadb/chroma", tag: "1.5.8" },
        },
      ],
      workloads: [],
      ragNodes: [
        {
          name: "kb",
          node: "local",
          binding: {
            provider: "chroma",
            endpoint: "placeholder",
            extraArgs: [],
          },
          backingService: "chroma-1",
        },
      ],
      gateways: [],
      pipelines: [],
      dependencies: [],
      onFailure: "rollback",
    },
  };
}

function writePin(rel: string, stage: "degraded" | "production"): void {
  qualificationOverrides.writeQualificationOverride(join(tmp, "qualification-overrides.tsv"), {
    rel,
    action: "pin",
    stage,
    author: "t",
    reason: "t",
  });
}

function writeDefaultPins(): void {
  writePin(REL_DEG, "degraded");
  writePin(REL_PROD, "production");
}

async function getComposite(name: string): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  return await capture(() => runComposite(["get", name]));
}

describe("composite get qualification notes (#518)", () => {
  test("R1: a catalog-experimental rel gets the experimental stderr note", async () => {
    writeDefaultPins();
    saveComposite(q518Manifest(), compositesDir);

    const res = await getComposite("q518");

    expect(res.code).toBe(0);
    expect(res.stderr).toContain(GPU_A_EXPERIMENTAL_LINE);
    expect(res.stderr.split("\n")).toContain(GPU_A_EXPERIMENTAL_TEXT);
  });

  test("R2: a pin-degraded rel gets the degraded stderr note", async () => {
    writeDefaultPins();
    saveComposite(q518Manifest(), compositesDir);

    const res = await getComposite("q518");

    expect(res.code).toBe(0);
    expect(res.stderr).toContain(GPU_B_DEGRADED_LINE);
    expect(res.stderr.split("\n")).toContain(GPU_B_DEGRADED_TEXT);
  });

  test("R3: the builtin stage remains when no overrides file exists", async () => {
    saveComposite(q518Manifest(), compositesDir);

    const res = await getComposite("q518");

    expect(res.code).toBe(0);
    expect(res.stderr).toContain(GPU_A_EXPERIMENTAL_LINE);
    expect(res.stderr.split("\n")).toContain(GPU_A_EXPERIMENTAL_TEXT);
    expect(res.stderr).not.toContain("gpu-b");
  });

  test("R4: qualification notes come in manifest order", async () => {
    writeDefaultPins();
    saveComposite(q518Manifest(), compositesDir);

    const res = await getComposite("q518");

    expect(res.code).toBe(0);
    const stderrLines = res.stderr.split("\n");
    const gpuAIndex = stderrLines.indexOf(GPU_A_EXPERIMENTAL_TEXT);
    const gpuBIndex = stderrLines.indexOf(GPU_B_DEGRADED_TEXT);
    expect(gpuAIndex).toBeGreaterThanOrEqual(0);
    expect(gpuBIndex).toBeGreaterThanOrEqual(0);
    expect(gpuAIndex).toBeLessThan(gpuBIndex);
  });

  test("R5: get help documents the qualification notes", async () => {
    const res = await capture(() => runComposite(["--help"]));

    expect(res.code).toBe(0);
    const getStart = res.stdout.indexOf("get <name>");
    const getEnd = res.stdout.indexOf("\n  status", getStart);
    expect(getStart).toBeGreaterThanOrEqual(0);
    expect(getEnd).toBeGreaterThan(getStart);
    expect(res.stdout.slice(getStart, getEnd)).toContain("qualification:");
  });

  test("G0: made-up rels are absent from the builtin catalog", () => {
    for (const rel of [REL_DEG, REL_PROD, REL_NONE]) {
      expect(catalog.BUILTIN_CATALOG.some((row) => row.rel === rel)).toBe(false);
    }
  });

  test("G1: production, unstaged, and alias targets are not flagged", async () => {
    writeDefaultPins();
    saveComposite(q518Manifest(), compositesDir);

    const res = await getComposite("q518");

    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("gpu-c");
    expect(res.stderr).not.toContain("gpu-d");
    expect(res.stderr).not.toContain("gpu-e");
  });

  test("G2: a production pin wins over the builtin experimental stage", async () => {
    writeDefaultPins();
    writePin(REL_EXP, "production");
    saveComposite(q518Manifest(), compositesDir);

    const res = await getComposite("q518");

    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("gpu-a");
  });

  test("G3: stdout is byte-identical with or without overrides", async () => {
    saveComposite(q518Manifest(), compositesDir);

    const withoutOverrides = await getComposite("q518");
    expect(withoutOverrides.code).toBe(0);

    writeDefaultPins();
    const withOverrides = await getComposite("q518");

    expect(withOverrides.code).toBe(0);
    expect(withOverrides.stdout).toBe(withoutOverrides.stdout);
    expect(withoutOverrides.stdout).not.toContain("qualification");
    expect(withOverrides.stdout).not.toContain("qualification");
    expect(withOverrides.stdout).toContain("kind: Composite");
    expect(withOverrides.stdout).toContain("name: q518");
  });

  test("G4: a composite without workloads keeps stderr empty", async () => {
    saveComposite(kbStackManifest(), compositesDir);

    const res = await getComposite("kb-stack");

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
  });

  test("G6: a qualification-stage read failure keeps exit 0, stdout and empty stderr", async () => {
    saveComposite(q518Manifest(), compositesDir);
    const baseline = await getComposite("q518");
    expect(baseline.code).toBe(0);

    const stagesSpy = spyOn(workloadRuntime, "catalogQualificationStages").mockImplementation(
      () => {
        throw new Error("q518 catalog read failure");
      },
    );
    try {
      const res = await getComposite("q518");

      expect(stagesSpy).toHaveBeenCalled();
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(baseline.stdout);
      expect(res.stdout).toContain("name: q518");
      expect(res.stderr).toBe("");
    } finally {
      stagesSpy.mockRestore();
    }
  });

  test("G5: a missing composite keeps the not-found error unchanged", async () => {
    const res = await getComposite("missing");

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("composite 'missing' not found");
    expect(res.stderr).not.toContain("qualification:");
  });
});
