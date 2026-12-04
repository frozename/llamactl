// Part of #518: discover flags experimental and degraded rels
import { type discovery, qualificationOverrides } from "@llamactl/core";
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runDiscover } from "../src/commands/discover.js";
import {
  __resetTestSeams,
  __setTestSeams,
  isLocalDispatch,
  resetGlobals,
  setGlobals,
} from "../src/dispatcher.js";
import { mkdirSync, mkdtempSync, rmSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";
const GLM_FILE = "GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN_FILE = "gemma-4-E4B-it-Q8_0.gguf";
const HEADER = "filter=other profile=balanced author=unsloth limit=5";

const ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
  "LOCAL_AI_RECOMMENDATIONS_SOURCE",
  "LLAMACTL_NODE",
] as const;

type DiscoverDeps = {
  discover: () => Promise<discovery.DiscoveryResult | null>;
};

type DiscoverCommandWithDeps = (args: string[], deps: DiscoverDeps) => Promise<number>;

const runDiscoverWithDeps = runDiscover as DiscoverCommandWithDeps;

let tmp = "";
let qualificationOverridesFile = "";
let savedEnv: Record<string, string | undefined> = {};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-discover-"));
  for (const dir of ["workloads", "models", "runtime", "bin", "dev"]) {
    mkdirSync(join(tmp, dir), { recursive: true });
  }
  qualificationOverridesFile = join(tmp, "qualification-overrides.tsv");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: join(tmp, "workloads"),
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LOCAL_AI_RUNTIME_DIR: join(tmp, "runtime"),
    LLAMA_CPP_MODELS: join(tmp, "models"),
    LLAMA_CPP_BIN: join(tmp, "bin"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: qualificationOverridesFile,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "curated-models.tsv"),
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
  });
  Reflect.deleteProperty(process.env, "LLAMACTL_NODE");
});

afterEach(() => {
  for (const key of ENV_KEYS) restoreEnv(key, savedEnv[key]);
  __resetTestSeams();
  resetGlobals();
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  qualificationOverridesFile = "";
});

function setupLocalDispatch(): void {
  __setTestSeams({ config: configSchema.freshConfig() });
  setGlobals({ nodeName: "local", contextName: null, configPath: null });
  expect(isLocalDispatch()).toBe(true);
}

function setupRemoteSeam(discoveryResult: discovery.DiscoveryResult | null): void {
  const cfg = configSchema.freshConfig();
  cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
  const mockClient = {
    discover: {
      // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the tRPC procedure.
      query: async () => discoveryResult,
    },
  } as unknown as NodeClient;
  __setTestSeams({ config: cfg, nodeClient: mockClient });
  setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });
}

function writeStage(
  rel: string,
  action: "pin" | "applied",
  stage: "candidate" | "validated" | "degraded",
): void {
  qualificationOverrides.writeQualificationOverride(qualificationOverridesFile, {
    rel,
    action,
    stage,
    author: "t",
    reason: "t",
  });
}

function discoveryRow(overrides: Partial<discovery.DiscoveryRow>): discovery.DiscoveryRow {
  return {
    fit: "good",
    fitScore: 85,
    class: "general",
    catalogStatus: "curated",
    repo: "acme/Foo-GGUF",
    file: "foo-q4_k_m.gguf",
    rel: "acme/Foo-GGUF/q4_k_m",
    quant: "q4",
    downloads: 1200,
    likes: 34,
    updated: "2026-05-01",
    pipeline: "text-generation",
    estimatedSize: "4.1G",
    visionStatus: "text",
    ...overrides,
  };
}

function glmRow(): discovery.DiscoveryRow {
  return discoveryRow({
    fit: "excellent",
    fitScore: 95,
    class: "reasoning",
    repo: "aj9o9/GLM-5.3-Flash-GGUF",
    file: GLM_FILE,
    rel: GLM,
    quant: "iq2",
    downloads: 500,
    likes: 12,
    updated: "2026-04-15",
    estimatedSize: "38.0G",
  });
}

function plainRow(): discovery.DiscoveryRow {
  return discoveryRow({
    fit: "fair",
    fitScore: 70,
    class: "multimodal",
    repo: "unsloth/gemma-4-E4B-it-GGUF",
    file: PLAIN_FILE,
    rel: PLAIN,
    quant: "q8",
    downloads: 800,
    likes: 21,
    updated: "2026-04-20",
    estimatedSize: "8.2G",
    visionStatus: "ready",
  });
}

function unstagedRow(): discovery.DiscoveryRow {
  return discoveryRow({ catalogStatus: "new" });
}

function resultFor(rows: discovery.DiscoveryRow[]): discovery.DiscoveryResult {
  return {
    filter: "other",
    profile: "balanced",
    author: "unsloth",
    limit: 5,
    rows,
  };
}

async function invoke(
  args: string[],
  fixture: discovery.DiscoveryResult,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const { result, stdout, stderr } = await captureProcessStreams(() =>
    runDiscoverWithDeps(args, {
      // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the injected discovery seam.
      discover: async () => fixture,
    }),
  );
  return { code: result, stdout, stderr };
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function firstLine(row: discovery.DiscoveryRow): string {
  return `  ${padRight(row.class, 11)} ${padRight(row.fit, 10)} status=${padRight(row.catalogStatus, 11)} quant=${padRight(row.quant, 6)} size=${padRight(row.estimatedSize, 10)} vision=${padRight(row.visionStatus, 11)} repo=${row.repo}`;
}

function fileLine(row: discovery.DiscoveryRow): string {
  return `             file=${row.file} downloads=${String(row.downloads)} likes=${String(row.likes)} updated=${row.updated} task=${row.pipeline} rel=${row.rel}`;
}

describe("#518 discover qualification flags", () => {
  test("#518 R1 flags a catalog-experimental rel in local discover output", async () => {
    setupLocalDispatch();
    const row = glmRow();

    const result = await invoke([], resultFor([row]));

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.split("\n");
    expect(lines[0]).toBe(HEADER);
    expect(lines[1]).toBe(firstLine(row));
    expect(lines[2]).toBe(`${fileLine(row)} qualification=experimental`);
  });

  test("#518 R2 flags a pin-degraded rel in local discover output", async () => {
    writeStage(PLAIN, "pin", "degraded");
    setupLocalDispatch();
    const row = plainRow();

    const result = await invoke([], resultFor([row]));

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.split("\n")[2]).toBe(`${fileLine(row)} qualification=degraded`);
  });

  test("#518 R3 flags an applied-degraded rel in local discover output", async () => {
    writeStage(PLAIN, "applied", "degraded");
    setupLocalDispatch();
    const row = plainRow();

    const result = await invoke([], resultFor([row]));

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.split("\n")[2]).toBe(`${fileLine(row)} qualification=degraded`);
  });

  test("#518 R4 keeps unstaged output byte-identical and only flags the GLM row", async () => {
    setupLocalDispatch();
    const unstaged = unstagedRow();
    const glm = glmRow();

    const result = await invoke([], resultFor([unstaged, glm]));

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      [
        HEADER,
        firstLine(unstaged),
        fileLine(unstaged),
        `             try: llama-candidate-test ${unstaged.repo}`,
        firstLine(glm),
        `${fileLine(glm)} qualification=experimental`,
        "",
      ].join("\n"),
    );
  });

  test("#518 R5 candidate and validated pins clear the experimental flag", async () => {
    setupLocalDispatch();

    for (const stage of ["candidate", "validated"] as const) {
      writeStage(GLM, "pin", stage);
      const row = glmRow();

      const result = await invoke([], resultFor([row]));

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const line = result.stdout.split("\n")[2];
      expect(line).toBe(fileLine(row));
      expect(line).not.toContain("qualification=");
    }
  });

  test("#518 R6 help documents experimental and degraded qualification stages", async () => {
    const { result, stdout, stderr } = await captureProcessStreams(() => runDiscover(["--help"]));

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("qualification=<stage>");
    expect(stdout).toContain("experimental");
    expect(stdout).toContain("degraded");
  });

  test("#518 G1 remote rows stay unannotated because the stage map is node-local", async () => {
    writeStage(PLAIN, "pin", "degraded");
    const glm = glmRow();
    const plain = plainRow();
    const fixture = resultFor([glm, plain]);
    setupRemoteSeam(fixture);

    const result = await invoke([], fixture);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`rel=${GLM}`);
    expect(result.stdout).toContain(`rel=${PLAIN}`);
    expect(result.stdout).not.toContain("qualification=");
  });
});
