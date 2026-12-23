// Part of #517 — RED tests pinning the pre-spawn refusal of inherited
// llama.cpp model-source environment variables in `llamactl admit measure`.
// At the pinned base the marker binary runs, exits 1, and the run reports
// "process exited before health check passed" with status 1. Post-fix the
// validator fires before the sandbox launch: status 2, the refusal on stderr,
// no marker, no measured-memory cache.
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

function buildModelHostYaml(modelRel: string): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelHost",
    "metadata:",
    "  name: test-measure-host",
    "  labels: {}",
    "spec:",
    "  engine: omlx",
    "  node: local",
    "  enabled: true",
    `  binary: "${binaryPath}"`,
    "  timeoutSeconds: 1",
    "  resources:",
    "    expectedMemoryGiB: 2",
    "  hostedModels:",
    `    - rel: ${modelRel}`,
    "  extraArgs: []",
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

function runMeasure(
  yamlPath: string,
  port: number,
  envPatch: Record<string, string> = {},
): SpawnSyncReturns<string> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("LLAMA_ARG_")),
  );
  Object.assign(env, envPatch);
  env["LLAMACTL_RESIDENCY_STORE"] = storePath;
  env["LLAMACTL_MEASURED_MEMORY_PATH"] = cachePath;
  env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmp, "missing-custom-catalog.tsv");
  env["LLAMA_CPP_MODELS"] = modelsDir;
  return spawnSync("bun", [BIN, "admit", "measure", yamlPath, `--port=${String(port)}`], {
    encoding: "utf8",
    timeout: 15_000,
    cwd: tmp,
    env,
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-admit-measure-model-source-env-"));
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

const REFUSED_MODEL_SOURCE_ENV_VARS = [
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_DOCKER_REPO",
] as const;

type RefusedModelSourceEnvVar = (typeof REFUSED_MODEL_SOURCE_ENV_VARS)[number];

interface RefusedModelSourceEnvCase {
  variable: RefusedModelSourceEnvVar;
  value: string;
}

const REFUSED_MODEL_SOURCE_ENV_CASES: RefusedModelSourceEnvCase[] = [
  { variable: "LLAMA_ARG_HF_REPO", value: "org/GLM-GGUF:Q4_K_M" },
  { variable: "LLAMA_ARG_MODEL_URL", value: "https://example.invalid/glm.gguf" },
  { variable: "LLAMA_ARG_DOCKER_REPO", value: "ai/glm" },
];

describe("#517 admit measure model-source environment refusal", () => {
  // Kills: dropping any variable from the inherited model-source refusal list —
  // llama.cpp would read it in the sandbox and launch an artifact the gate never
  // resolved.
  test.each(REFUSED_MODEL_SOURCE_ENV_CASES)(
    "R1: $variable refuses before any spawn",
    async ({ variable, value }: RefusedModelSourceEnvCase) => {
      const yamlPath = join(yamlDir, `r1-${variable.toLowerCase()}.yaml`);
      writeFileSync(yamlPath, buildWorkloadYaml([]));
      const port = await freePort();
      const r = runMeasure(yamlPath, port, { [variable]: value });
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(
        `admit measure: ModelRun sandbox launch cannot inherit ${variable} from the environment;`,
      );
      expect(r.stderr).toContain(
        "the sandbox llama-server takes its model from spec.target, the artifact the #517 exclusive residency-group gate checks and the measured-memory key names",
      );
      expect(existsSync(markerPath)).toBe(false);
      expect(existsSync(cachePath)).toBe(false);
    },
    20_000,
  );

  // Kills: interpolating the inherited value into the refusal — a secret or
  // private repository name in the environment would leak into CLI output.
  test("R2: the refusal does not echo the inherited value", async () => {
    const yamlPath = join(yamlDir, "r2.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml([]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LLAMA_ARG_HF_REPO: "secret-org/secret-repo" });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).not.toContain("secret-org");
    expect(r.stdout).not.toContain("secret-org");
  }, 20_000);

  // Kills: running the exclusive residency-group gate before the inherited
  // model-source refusal — the operator would see a misleading occupancy error
  // for an artifact llama.cpp was never going to launch.
  test("R3: the inherited-variable refusal precedes the exclusive-group gate", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "r3.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml([], GLM_REL));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, {
      LLAMA_ARG_MODEL_URL: "https://example.invalid/glm.gguf",
    });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("cannot inherit LLAMA_ARG_MODEL_URL from the environment;");
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(r.stderr).not.toContain("is held by qwen-prod");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: treating an empty inherited value as a model source — llama.cpp
  // ignores empty LLAMA_ARG_* values, so the sandbox launch must proceed.
  test("G1: an empty LLAMA_ARG_HF_REPO value still launches the sandbox", async () => {
    const yamlPath = join(yamlDir, "g1.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml([]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LLAMA_ARG_HF_REPO: "" });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(existsSync(markerPath)).toBe(true);
    expect(r.stderr).not.toContain("cannot inherit");
  }, 20_000);

  // Kills: refusing model-source variables that cannot decide the launch —
  // the sandbox's own --model overrides LLAMA_ARG_MODEL, and LLAMA_ARG_HF_FILE
  // matters only when a Hugging Face repository source was selected.
  test("G2: LLAMA_ARG_MODEL and LLAMA_ARG_HF_FILE still launch the sandbox", async () => {
    const yamlPath = join(yamlDir, "g2.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml([]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, {
      LLAMA_ARG_MODEL: "/x/other.gguf",
      LLAMA_ARG_HF_FILE: "f.gguf",
    });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(existsSync(markerPath)).toBe(true);
    expect(r.stderr).not.toContain("cannot inherit");
  }, 20_000);

  // Kills: applying the llama.cpp inherited-environment refusal to oMLX —
  // oMLX does not read LLAMA_ARG_*, so a ModelHost sandbox launch must proceed.
  test("G3: an oMLX ModelHost ignores LLAMA_ARG_HF_REPO", async () => {
    const yamlPath = join(yamlDir, "g3.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("test/fake-model"));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LLAMA_ARG_HF_REPO: "org/GLM-GGUF:Q4_K_M" });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(existsSync(markerPath)).toBe(true);
    expect(r.stderr).not.toContain("cannot inherit");
  }, 20_000);

  // Kills: checking the inherited environment before spec.extraArgs — the
  // explicit -hf refusal names the operator-authored manifest problem and must
  // decide first.
  test("G4: an explicit -hf extraArgs refusal precedes the environment refusal", async () => {
    const yamlPath = join(yamlDir, "g4.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml(["-hf", "org/repo"]));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LLAMA_ARG_HF_REPO: "org/GLM-GGUF:Q4_K_M" });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("ModelRun spec.extraArgs cannot carry -hf;");
    expect(r.stderr).not.toContain("cannot inherit");
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);
});
