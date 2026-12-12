// Part of #517 — RED tests pinning the pre-spawn model-source refusal in
// `llamactl admit measure`. At the pinned base spec.extraArgs are appended
// after the sandbox's own --model and llama.cpp keeps the last model source,
// so the marker binary runs, exits 1, and the run reports "process exited
// before health check passed" with status 1. Post-fix the validator fires in
// readLaunchConfig: status 2, the refusal on stderr, no marker, no
// measured-memory cache. The hermetic subprocess harness is copied from
// admit-measure-exclusive-group.test.ts.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";
import type { SpawnSyncReturns } from "node:child_process";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const BIN = join(import.meta.dir, "../src/bin.ts");
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";

let tmp = "";
let storePath = "";
let cachePath = "";
let modelsDir = "";
let markerPath = "";
let binaryPath = "";
let yamlDir = "";

function seedPathTo(target: ResidencyState): ResidencyState[] {
  switch (target) {
    case "downloaded":
      return ["downloaded"];
    case "loading":
      return ["downloaded", "loading"];
    case "warming":
      return ["downloaded", "loading", "warming"];
    case "ready":
      return ["downloaded", "loading", "warming", "ready"];
    case "draining":
      return ["downloaded", "loading", "warming", "ready", "draining"];
    case "unloading":
      return ["downloaded", "loading", "warming", "ready", "draining", "unloading"];
    case "failed":
      return ["downloaded", "loading", "failed"];
    case "unavailable":
      throw new Error(`no seed path to residency state ${target}`);
  }
}

// Real-store seed of qwen-prod ready under the apply-profile fence owner —
// the same seeding rule the residency suites use.
function seedReady(model: string): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const to of seedPathTo("ready")) {
      const result = store.transitionResidencyState({
        fenceToken: fence.fenceToken,
        model,
        ...(to === "loading" ? { group: GROUP } : {}),
        to,
        expectedVersion: store.getResidencyState(model)?.version ?? 0,
        nowMs: NOW,
      });
      expect(result.ok).toBe(true);
    }
  } finally {
    store.close();
  }
}

function buildWorkloadYaml(extraArgs: string[], modelRel = "test/fake-model.gguf"): string {
  const extraArgsYaml =
    extraArgs.length === 0
      ? "  extraArgs: []"
      : ["  extraArgs:", ...extraArgs.map((arg) => `    - ${JSON.stringify(arg)}`)].join("\n");
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelRun",
    "metadata:",
    "  name: test-measure-workload",
    "  labels: {}",
    "spec:",
    "  node: local",
    "  enabled: true",
    `  binary: "${binaryPath}"`,
    "  timeoutSeconds: 1",
    "  resources:",
    "    expectedMemoryGiB: 2",
    "  target:",
    "    kind: rel",
    `    value: ${modelRel}`,
    extraArgsYaml,
    "  restartPolicy: Always",
  ].join("\n");
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

function runMeasure(yamlPath: string, port: number): SpawnSyncReturns<string> {
  return spawnSync("bun", [BIN, "admit", "measure", yamlPath, `--port=${String(port)}`], {
    encoding: "utf8",
    env: {
      ...process.env,
      LLAMACTL_RESIDENCY_STORE: storePath,
      LLAMACTL_MEASURED_MEMORY_PATH: cachePath,
      LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing-custom-catalog.tsv"),
      LLAMA_CPP_MODELS: modelsDir,
    },
    timeout: 15_000,
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-admit-measure-model-source-"));
  storePath = join(tmp, "residency", "operations.sqlite");
  cachePath = join(tmp, "measured-memory.json");
  modelsDir = join(tmp, "models");
  markerPath = join(tmp, "marker");
  yamlDir = join(tmp, "yaml");
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(yamlDir, { recursive: true });
  binaryPath = join(tmp, "marker-server.sh");
  writeFileSync(binaryPath, `#!/bin/sh\necho ran >> "${markerPath}"\nexit 1\n`);
  chmodSync(binaryPath, 0o755);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("#517 admit measure model-source flag refusal", () => {
  // Kills: no model-source validation — the uncatalogued spec.target has no
  // residency group, while the extraArgs --model points into z13-large-gpu,
  // so the sandbox boots an artifact the gate never checked.
  test("M1: a separate --model token refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "m1.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml(["--model", join(modelsDir, GLM_REL)]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(
      "admit measure: ModelRun spec.extraArgs cannot carry --model; the sandbox llama-server takes its model from spec.target, the artifact the #517 exclusive residency-group gate checks and the measured-memory key names",
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: scanning only pair-form flags — the single-token --model=<path>
  // spelling overrides the sandbox model just as surely.
  test("M2: an equals-form --model token refuses before any spawn", async () => {
    const yamlPath = join(yamlDir, "m2.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml(["--model=/x/other.gguf"]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("ModelRun spec.extraArgs cannot carry --model;");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: scanning only long flags — llama.cpp accepts -m as the same model
  // source and keeps its last value.
  test("M3: the short -m flag refuses before any spawn", async () => {
    const yamlPath = join(yamlDir, "m3.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml(["-m", "/x/other.gguf"]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("ModelRun spec.extraArgs cannot carry -m;");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: no underscore normalization — llama.cpp normalizes '_' to '-' in
  // long option names, so --hf_repo is the HF source flag --hf-repo.
  test("M4: the underscore --hf_repo spelling refuses as --hf-repo", async () => {
    const yamlPath = join(yamlDir, "m4.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml(["--hf_repo=org/repo"]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("ModelRun spec.extraArgs cannot carry --hf-repo;");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: omitting the short HF alias — -hf selects a Hugging Face model
  // source rather than the gated spec.target artifact.
  test("M5: the short -hf flag refuses before any spawn", async () => {
    const yamlPath = join(yamlDir, "m5.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml(["-hf", "org/repo"]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("ModelRun spec.extraArgs cannot carry -hf;");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Control: exact-name matching must not refuse draft-model or unrelated
  // flags whose names merely start with a model-source flag.
  test("C1: draft-model and unrelated flags still reach the sandbox launch", async () => {
    const yamlPath = join(yamlDir, "c1.yaml");
    writeFileSync(
      yamlPath,
      buildWorkloadYaml(["--model-draft", "/x/d.gguf", "-md", "/x/d2.gguf", "-ngl", "99"]),
    );
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(existsSync(markerPath)).toBe(true);
    expect(r.stderr).not.toContain("cannot carry");
  }, 20_000);
});

// Literal copy of ADMIT_MEASURE_MODEL_SOURCE_FLAGS, kept independent of the
// source constant so deleting an entry there fails a row here. Only long
// (--) flags accept the single-token --flag=value spelling.
const MODEL_SOURCE_FLAG_ROWS: readonly { flag: string; equalsForm: boolean }[] = [
  { flag: "-m", equalsForm: false },
  { flag: "--model", equalsForm: true },
  { flag: "-mu", equalsForm: false },
  { flag: "--model-url", equalsForm: true },
  { flag: "-hf", equalsForm: false },
  { flag: "-hfr", equalsForm: false },
  { flag: "--hf-repo", equalsForm: true },
  { flag: "-dr", equalsForm: false },
  { flag: "--docker-repo", equalsForm: true },
];

interface ModelSourceCase {
  label: string;
  flag: string;
  extraArgs: string[];
}

const MODEL_SOURCE_CASES: ModelSourceCase[] = [
  ...MODEL_SOURCE_FLAG_ROWS.map(({ flag }) => ({
    label: `${flag} value`,
    flag,
    extraArgs: [flag, "/x/other.gguf"],
  })),
  ...MODEL_SOURCE_FLAG_ROWS.filter(({ equalsForm }) => equalsForm).map(({ flag }) => ({
    label: `${flag}=value`,
    flag,
    extraArgs: [`${flag}=/x/other.gguf`],
  })),
];

describe("#517 admit measure refuses every model-source flag", () => {
  // Kills: dropping any entry from ADMIT_MEASURE_MODEL_SOURCE_FLAGS — that
  // flag would reach the sandbox launch and override spec.target.
  test.each(MODEL_SOURCE_CASES)(
    "T: $label refuses before any spawn",
    async ({ label, flag, extraArgs }: ModelSourceCase) => {
      const yamlPath = join(yamlDir, `t-${label.replaceAll(/[^A-Za-z0-9]+/g, "_")}.yaml`);
      writeFileSync(yamlPath, buildWorkloadYaml(extraArgs));
      const port = await freePort();
      const r = runMeasure(yamlPath, port);
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`ModelRun spec.extraArgs cannot carry ${flag};`);
      expect(existsSync(markerPath)).toBe(false);
      expect(existsSync(cachePath)).toBe(false);
    },
    20_000,
  );
});
