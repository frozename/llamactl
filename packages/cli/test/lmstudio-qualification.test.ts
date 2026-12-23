// Part of #518: lmstudio scan/import flag experimental and degraded rels
import { qualificationOverrides } from "@llamactl/core";
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runLMStudio } from "../src/commands/lmstudio.js";
import { __resetTestSeams, __setTestSeams, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const ENV_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_MACHINE_PROFILE",
  "LOCAL_AI_RECOMMENDATIONS_SOURCE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
  "LOCAL_AI_PRESET_OVERRIDES_FILE",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LLAMACTL_TEST_PROFILE",
  "LMSTUDIO_MODELS_DIR",
] as const;

const REL_A = "ExampleLM-GGUF/ExampleLM-UD-Q4_K_M.gguf";
const REL_B = "TinyModel-GGUF/TinyModel-Q8_0.gguf";

type TempRuntime = {
  env: NodeJS.ProcessEnv;
  devStorage: string;
  runtimeDir: string;
  modelsDir: string;
  customCatalogFile: string;
  qualificationOverridesFile: string;
  cleanup: () => void;
};

function makeTempRuntime(): TempRuntime {
  const devStorage = mkdtempSync(join(tmpdir(), "llamactl-lmstudio-test-"));
  const runtimeDir = join(devStorage, "ai-models", "local-ai");
  const modelsDir = join(devStorage, "ai-models", "llama.cpp", "models");
  const customCatalogFile = join(runtimeDir, "curated-models.tsv");
  const qualificationOverridesFile = join(runtimeDir, "qualification-overrides.tsv");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? "/tmp",
    DEV_STORAGE: devStorage,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
    LOCAL_AI_CUSTOM_CATALOG_FILE: customCatalogFile,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(runtimeDir, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: qualificationOverridesFile,
  };
  return {
    env,
    devStorage,
    runtimeDir,
    modelsDir,
    customCatalogFile,
    qualificationOverridesFile,
    cleanup: (): void => {
      rmSync(devStorage, { recursive: true, force: true });
    },
  };
}

function makeLMTree(root: string): void {
  const acme = join(root, "acme", "ExampleLM-GGUF");
  mkdirSync(acme, { recursive: true });
  writeFileSync(join(acme, "ExampleLM-UD-Q4_K_M.gguf"), "demo");
  const widgets = join(root, "widgets", "TinyModel-GGUF", "q8");
  mkdirSync(widgets, { recursive: true });
  writeFileSync(join(widgets, "TinyModel-Q8_0.gguf"), "demo");
}

type PinStage = "experimental" | "degraded" | "validated" | "candidate" | "production";
type JsonRow = Record<string, unknown>;

let temp: TempRuntime;
let snapshot: Record<string, string | undefined>;

beforeEach(() => {
  snapshot = {};
  for (const key of ENV_KEYS) {
    snapshot[key] = process.env[key];
  }

  temp = makeTempRuntime();
  for (const key of [
    "DEV_STORAGE",
    "LOCAL_AI_RUNTIME_DIR",
    "LLAMA_CPP_MODELS",
    "LLAMA_CPP_MACHINE_PROFILE",
    "LOCAL_AI_RECOMMENDATIONS_SOURCE",
    "LOCAL_AI_CUSTOM_CATALOG_FILE",
    "LOCAL_AI_PRESET_OVERRIDES_FILE",
    "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  ] as const) {
    const value = temp.env[key];
    if (value !== undefined) process.env[key] = value;
  }
  process.env["LLAMACTL_TEST_PROFILE"] = join(temp.devStorage, "profile");
  delete process.env["LMSTUDIO_MODELS_DIR"];
  mkdirSync(temp.runtimeDir, { recursive: true });
  __setTestSeams({ config: configSchema.freshConfig() });
  resetGlobals();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  __resetTestSeams();
  resetGlobals();
  temp.cleanup();
});

function makeTree(): string {
  const tree = join(temp.devStorage, "lmstudio", "models");
  makeLMTree(tree);
  return tree;
}

function pinStage(rel: string, stage: PinStage): void {
  qualificationOverrides.writeQualificationOverride(temp.qualificationOverridesFile, {
    rel,
    action: "pin",
    stage,
    author: "t",
    reason: "t",
  });
}

function pinDefaultStages(): void {
  pinStage(REL_A, "experimental");
  pinStage(REL_B, "degraded");
}

async function invoke(args: string[]): Promise<{ result: number; stdout: string; stderr: string }> {
  return await captureProcessStreams(() => runLMStudio(args));
}

function rowsFromJson(stdout: string, key: "models" | "items" | "applied" | "skipped"): JsonRow[] {
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  return parsed[key] as JsonRow[];
}

function expectNoQualificationKey(rows: JsonRow[]): void {
  for (const row of rows) {
    expect("qualificationStage" in row).toBe(false);
  }
}

function resetCustomCatalog(): void {
  rmSync(temp.customCatalogFile, { force: true });
}

describe("#518 lmstudio qualification", () => {
  test("R1: scan text flags experimental and degraded pins", async () => {
    const tree = makeTree();
    pinDefaultStages();

    const { result, stdout } = await invoke(["scan", `--root=${tree}`]);

    expect(result).toBe(0);
    const lines = stdout.split("\n");
    expect(lines[0]).toBe(`root=${tree} (2 models)`);
    expect(lines[1]?.endsWith(" qualification=experimental")).toBe(true);
    expect(lines[2]?.endsWith(" qualification=degraded")).toBe(true);
  });

  test("R2: scan json rows carry qualificationStage", async () => {
    const tree = makeTree();
    pinDefaultStages();

    const { result, stdout } = await invoke(["scan", `--root=${tree}`, "--json"]);

    expect(result).toBe(0);
    const models = rowsFromJson(stdout, "models");
    expect(models[0]?.["qualificationStage"]).toBe("experimental");
    expect(models[1]?.["qualificationStage"]).toBe("degraded");
  });

  test("R3: import preview text puts the qualification suffix after action and reason", async () => {
    const tree = makeTree();
    pinDefaultStages();
    const targetB = join(temp.modelsDir, "TinyModel-GGUF", "TinyModel-Q8_0.gguf");
    mkdirSync(join(temp.modelsDir, "TinyModel-GGUF"), { recursive: true });
    writeFileSync(targetB, "existing");

    const { result, stdout } = await invoke(["import", `--root=${tree}`]);

    expect(result).toBe(0);
    const lines = stdout.split("\n");
    const rowA = lines.find((line) => line.includes(`rel=${REL_A}`)) ?? "";
    const rowB = lines.find((line) => line.includes(`rel=${REL_B}`)) ?? "";
    expect(rowA).toMatch(
      /^ {2}link-and-add\s+rel=ExampleLM-GGUF\/ExampleLM-UD-Q4_K_M\.gguf\s+target=\S+ qualification=experimental$/,
    );
    expect(rowB.endsWith(`— Target path already exists: ${targetB} qualification=degraded`)).toBe(
      true,
    );
  });

  test("R4: import preview json rows carry qualificationStage", async () => {
    const tree = makeTree();
    pinDefaultStages();

    const { result, stdout } = await invoke(["import", `--root=${tree}`, "--json"]);

    expect(result).toBe(0);
    const items = rowsFromJson(stdout, "items");
    expect(items[0]?.["qualificationStage"]).toBe("experimental");
    expect(items[1]?.["qualificationStage"]).toBe("degraded");
  });

  test("R5: import apply text keeps the summary and flags applied rows", async () => {
    const tree = makeTree();
    pinDefaultStages();

    const { result, stdout } = await invoke(["import", `--root=${tree}`, "--apply"]);

    expect(result).toBe(0);
    const lines = stdout.split("\n");
    expect(lines[0]).toBe(`root=${tree} applied=2 skipped=0 errors=0`);
    expect(lines[1]).toBe(`  link-and-add     rel=${REL_A} qualification=experimental`);
    expect(lines[2]).toBe(`  link-and-add     rel=${REL_B} qualification=degraded`);
  });

  test("R6: import apply json rows carry qualificationStage", async () => {
    const tree = makeTree();
    pinDefaultStages();

    const { result, stdout } = await invoke(["import", `--root=${tree}`, "--apply", "--json"]);

    expect(result).toBe(0);
    const applied = rowsFromJson(stdout, "applied");
    expect(applied[0]?.["qualificationStage"]).toBe("experimental");
    expect(applied[1]?.["qualificationStage"]).toBe("degraded");
  });

  test("R7: repeat import apply flags skip rows in text and json", async () => {
    const tree = makeTree();
    pinDefaultStages();
    const first = await invoke(["import", `--root=${tree}`, "--apply"]);
    expect(first.result).toBe(0);

    const second = await invoke(["import", `--root=${tree}`, "--apply"]);

    expect(second.result).toBe(0);
    const lines = second.stdout.split("\n");
    const rowA = lines.find((line) => line.includes(`rel=${REL_A}`)) ?? "";
    const rowB = lines.find((line) => line.includes(`rel=${REL_B}`)) ?? "";
    expect(rowA).toContain("skip-already-catalogued");
    expect(rowB).toContain("skip-already-catalogued");
    expect(rowA.endsWith("— Catalog already contains this rel qualification=experimental")).toBe(
      true,
    );
    expect(rowB.endsWith("— Catalog already contains this rel qualification=degraded")).toBe(true);

    const json = await invoke(["import", `--root=${tree}`, "--apply", "--json"]);
    expect(json.result).toBe(0);
    const skipped = rowsFromJson(json.stdout, "skipped");
    expect(skipped[0]?.["qualificationStage"]).toBe("experimental");
    expect(skipped[1]?.["qualificationStage"]).toBe("degraded");
  });

  test("R8: help documents text and json qualification rows", async () => {
    const { result, stdout } = await invoke(["--help"]);

    expect(result).toBe(0);
    expect(stdout).toContain("ends with 'qualification=<stage>'");
    expect(stdout).toContain("--json rows carry qualificationStage");
  });

  test("G1: with no pins, text and json rows stay unflagged", async () => {
    const tree = makeTree();

    const scanText = await invoke(["scan", `--root=${tree}`]);
    expect(scanText.result).toBe(0);
    expect(scanText.stdout).not.toContain("qualification=");

    const scanJson = await invoke(["scan", `--root=${tree}`, "--json"]);
    expect(scanJson.result).toBe(0);
    expectNoQualificationKey(rowsFromJson(scanJson.stdout, "models"));

    const previewText = await invoke(["import", `--root=${tree}`]);
    expect(previewText.result).toBe(0);
    expect(previewText.stdout).not.toContain("qualification=");

    const previewJson = await invoke(["import", `--root=${tree}`, "--json"]);
    expect(previewJson.result).toBe(0);
    expectNoQualificationKey(rowsFromJson(previewJson.stdout, "items"));

    const applyJson = await invoke(["import", `--root=${tree}`, "--apply", "--json"]);
    expect(applyJson.result).toBe(0);
    expectNoQualificationKey(rowsFromJson(applyJson.stdout, "applied"));
    expectNoQualificationKey(rowsFromJson(applyJson.stdout, "skipped"));

    const applyText = await invoke(["import", `--root=${tree}`, "--apply"]);
    expect(applyText.result).toBe(0);
    expect(applyText.stdout).not.toContain("qualification=");

    const repeatJson = await invoke(["import", `--root=${tree}`, "--apply", "--json"]);
    expect(repeatJson.result).toBe(0);
    expectNoQualificationKey(rowsFromJson(repeatJson.stdout, "applied"));
    expectNoQualificationKey(rowsFromJson(repeatJson.stdout, "skipped"));
  });

  test("G2: validated, candidate and production pins produce no flag", async () => {
    const tree = makeTree();

    for (const stage of ["validated", "candidate", "production"] as const) {
      pinStage(REL_A, stage);
      pinStage(REL_B, stage);

      const scanText = await invoke(["scan", `--root=${tree}`]);
      expect(scanText.result).toBe(0);
      expect(scanText.stdout).not.toContain("qualification=");

      const scanJson = await invoke(["scan", `--root=${tree}`, "--json"]);
      expect(scanJson.result).toBe(0);
      expectNoQualificationKey(rowsFromJson(scanJson.stdout, "models"));

      const previewText = await invoke(["import", `--root=${tree}`]);
      expect(previewText.result).toBe(0);
      expect(previewText.stdout).not.toContain("qualification=");

      const previewJson = await invoke(["import", `--root=${tree}`, "--json"]);
      expect(previewJson.result).toBe(0);
      expectNoQualificationKey(rowsFromJson(previewJson.stdout, "items"));

      const applyText = await invoke(["import", `--root=${tree}`, "--apply", "--no-link"]);
      expect(applyText.result).toBe(0);
      expect(applyText.stdout).not.toContain("qualification=");
      resetCustomCatalog();

      const applyJson = await invoke([
        "import",
        `--root=${tree}`,
        "--apply",
        "--no-link",
        "--json",
      ]);
      expect(applyJson.result).toBe(0);
      expectNoQualificationKey(rowsFromJson(applyJson.stdout, "applied"));
      expectNoQualificationKey(rowsFromJson(applyJson.stdout, "skipped"));
      resetCustomCatalog();
    }
  });

  test("G3: remote scan rows are not overlaid with node-local pins", async () => {
    pinDefaultStages();
    const scanResponse = {
      root: "/remote/lmstudio",
      models: [
        {
          path: "/remote/lmstudio/acme/ExampleLM-GGUF/ExampleLM-UD-Q4_K_M.gguf",
          relativePath: "acme/ExampleLM-GGUF/ExampleLM-UD-Q4_K_M.gguf",
          publisher: "acme",
          repo: "acme/ExampleLM-GGUF",
          file: "ExampleLM-UD-Q4_K_M.gguf",
          rel: REL_A,
          sizeBytes: 4,
        },
        {
          path: "/remote/lmstudio/widgets/TinyModel-GGUF/q8/TinyModel-Q8_0.gguf",
          relativePath: "widgets/TinyModel-GGUF/q8/TinyModel-Q8_0.gguf",
          publisher: "widgets",
          repo: "widgets/TinyModel-GGUF",
          file: "TinyModel-Q8_0.gguf",
          rel: REL_B,
          sizeBytes: 4,
        },
      ],
    };
    const cfg = configSchema.freshConfig();
    cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
    const mockClient = {
      lmstudioScan: {
        query: () => Promise.resolve(scanResponse),
      },
    } as unknown as NodeClient;
    __setTestSeams({ config: cfg, nodeClient: mockClient });
    setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });

    const text = await invoke(["scan"]);
    expect(text.result).toBe(0);
    expect(text.stdout).not.toContain("qualification=");

    const json = await invoke(["scan", "--json"]);
    expect(json.result).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(scanResponse);
  });

  test("G4: scan usage line remains unchanged", async () => {
    const { result, stdout } = await invoke(["--help"]);

    expect(result).toBe(0);
    expect(stdout).toContain("  scan [--root=<dir>] [--json]");
  });
});
