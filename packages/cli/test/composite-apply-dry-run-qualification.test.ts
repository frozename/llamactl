// Part of #518
import { catalog, qualificationOverrides } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import type { ModelRunSpec } from "../../remote/src/workload/schema.js";

import { runComposite } from "../src/commands/composite.js";
import { EMPTY_GLOBALS, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const REL_EXP = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const REL_DEG = "q518-degraded/model.gguf";
const REL_PROD = "q518-production/model.gguf";
const REL_NONE = "q518-unstaged/none.gguf";

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-cli-composite-q518-"));
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: tmp,
    LLAMACTL_COMPOSITES_DIR: join(tmp, "composites"),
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

function writeTmp(name: string, contents: string): string {
  const path = join(tmp, name);
  writeFileSync(path, contents, "utf8");
  return path;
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

function qualificationManifestYaml(): string {
  return stringifyYaml({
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
  });
}

function emptyWorkloadsManifestYaml(): string {
  return stringifyYaml({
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
      dependencies: [],
      onFailure: "rollback",
    },
  });
}

function collidingNamesManifestYaml(): string {
  return stringifyYaml({
    apiVersion: "llamactl/v1",
    kind: "Composite",
    metadata: { name: "q518-collide" },
    spec: {
      services: [
        {
          kind: "chroma",
          name: "gpu-a",
          node: "local",
          runtime: "docker",
          port: 8001,
          image: { repository: "chromadb/chroma", tag: "1.5.8" },
        },
      ],
      workloads: [workload("gpu-a", { kind: "rel", value: REL_EXP })],
      ragNodes: [],
      gateways: [],
      pipelines: [],
      dependencies: [],
      onFailure: "rollback",
    },
  });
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

async function applyDryRun(manifestYaml: string): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const path = writeTmp("composite.yaml", manifestYaml);
  return await capture(() => runComposite(["apply", "-f", path, "--dry-run"]));
}

describe("composite apply --dry-run qualification suffixes (#518)", () => {
  test("sanity: made-up rels are absent from the builtin catalog", () => {
    for (const rel of [REL_DEG, REL_PROD, REL_NONE]) {
      expect(catalog.BUILTIN_CATALOG.some((row) => row.rel === rel)).toBe(false);
    }
  });

  test("R1: a catalog-experimental rel gets the experimental suffix", async () => {
    writeDefaultPins();

    const res = await applyDryRun(qualificationManifestYaml());

    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/\d+\. workload\/gpu-a qualification=experimental\n/);
  });

  test("R2: a pin-degraded rel gets the degraded suffix", async () => {
    writeDefaultPins();

    const res = await applyDryRun(qualificationManifestYaml());

    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/\d+\. workload\/gpu-b qualification=degraded\n/);
  });

  test("R3: the builtin stage remains when no overrides file exists", async () => {
    const res = await applyDryRun(qualificationManifestYaml());

    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/\d+\. workload\/gpu-a qualification=experimental\n/);
    expect(res.stdout).not.toContain("gpu-b qualification");
  });

  test("G1: production, unstaged, and alias targets keep exact unsuffixed lines", async () => {
    writeDefaultPins();

    const res = await applyDryRun(qualificationManifestYaml());

    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/\d+\. workload\/gpu-c\n/);
    expect(res.stdout).toMatch(/\d+\. workload\/gpu-d\n/);
    expect(res.stdout).toMatch(/\d+\. workload\/gpu-e\n/);
    expect(res.stdout).not.toContain("gpu-c qualification");
    expect(res.stdout).not.toContain("gpu-d qualification");
    expect(res.stdout).not.toContain("gpu-e qualification");
  });

  test("G2: a production pin wins over the builtin experimental stage", async () => {
    writeDefaultPins();
    writePin(REL_EXP, "production");

    const res = await applyDryRun(qualificationManifestYaml());

    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/\d+\. workload\/gpu-a\n/);
  });

  test("G3: an empty workload list is byte-identical with or without overrides", async () => {
    const withoutOverrides = await applyDryRun(emptyWorkloadsManifestYaml());
    expect(withoutOverrides.code).toBe(0);

    writeDefaultPins();
    const withOverrides = await applyDryRun(emptyWorkloadsManifestYaml());

    expect(withOverrides.code).toBe(0);
    expect(withOverrides.stdout).toBe(withoutOverrides.stdout);
    expect(withoutOverrides.stdout).not.toContain("qualification=");
    expect(withOverrides.stdout).not.toContain("qualification=");
  });

  test("G4: a non-workload component sharing a flagged workload's name stays unsuffixed", async () => {
    const res = await applyDryRun(collidingNamesManifestYaml());

    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/\d+\. workload\/gpu-a qualification=experimental\n/);
    expect(res.stdout).toMatch(/\d+\. service\/gpu-a\n/);
    expect(res.stdout).not.toContain("service/gpu-a qualification");
  });
});
