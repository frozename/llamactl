// Part of #518: bench preset and bench vision flag experimental and degraded rels
import { qualificationOverrides } from "@llamactl/core";
import { configSchema } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runBench } from "../src/commands/bench.js";
import { __resetTestSeams, __setTestSeams, resetGlobals } from "../src/dispatcher.js";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams, parseJsonRecord } from "./helpers.js";

const REL = "Uncatalogued-GGUF/uncatalogued-Q4_K_M.gguf";
const ENV_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_LOGS",
  "LLAMACTL_CONFIG",
  "LLAMACTL_RESIDENCY_STORE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LLAMA_CPP_HOST",
  "LLAMA_CPP_PORT",
  "LLAMA_CPP_MACHINE_PROFILE",
  "LOCAL_AI_SOURCE_MODEL",
  "LOCAL_AI_BENCH_IMAGE",
  "LOCAL_AI_RECOMMENDATIONS_SOURCE",
  "LOCAL_AI_PRESET_MACBOOK_PRO_48G_BEST_MODEL",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_PRESET_OVERRIDES_FILE",
] as const;

let tmp = "";
let binDir = "";
let qualificationFile = "";
let savedEnv: Record<string, string | undefined> = {};

function writeSuccessfulBenchBin(): void {
  const binPath = join(binDir, "llama-bench");
  writeFileSync(
    binPath,
    ["#!/bin/sh", `echo '{"n_gen":64,"n_prompt":0,"avg_ts":25.0}'`, "exit 0", ""].join("\n"),
  );
  chmodSync(binPath, 0o755);
}

function writeFailingBenchBin(): void {
  const binPath = join(binDir, "llama-bench");
  writeFileSync(binPath, ["#!/bin/sh", "exit 1", ""].join("\n"));
  chmodSync(binPath, 0o755);
}

function writeVisionBin(): void {
  const binPath = join(binDir, "llama-mtmd-cli");
  writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      "echo 'load time =  300.00 ms' >&2",
      "echo 'image slice encoded in 120 ms' >&2",
      "echo 'llama-mtmd-cli: prompt eval time =  50.25 ms per token (  55.5 tokens per second)' >&2",
      "echo 'llama-mtmd-cli: eval time =  20.00 ms per token (  12.5 tokens per second)' >&2",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(binPath, 0o755);
}

function pin(stage: "experimental" | "degraded" | "validated"): void {
  qualificationOverrides.writeQualificationOverride(
    qualificationFile,
    {
      rel: REL,
      action: "pin",
      stage,
      author: "test",
      reason: "bench flag",
    },
    "2026-11-28T00:00:00Z",
  );
}

function stdoutLines(stdout: string): string[] {
  return stdout
    .trimEnd()
    .split("\n")
    .filter((line) => line.length > 0);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-bench-qualification-"));
  const devStorage = join(tmp, "dev-storage");
  const runtimeDir = join(tmp, "runtime");
  const modelsDir = join(tmp, "models");
  binDir = join(tmp, "bin");
  qualificationFile = join(tmp, "qualification-overrides.tsv");
  mkdirSync(devStorage, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const modelPath = join(modelsDir, REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  writeFileSync(join(modelsDir, "Uncatalogued-GGUF", "mmproj-F16.gguf"), "");
  writeSuccessfulBenchBin();
  writeVisionBin();
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    DEV_STORAGE: devStorage,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_LOGS: join(tmp, "logs"),
    LLAMACTL_CONFIG: join(tmp, "config", "llamactl.yaml"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "residency", "operations.sqlite"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing-custom-catalog.tsv"),
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_HOST: "127.0.0.1",
    LLAMA_CPP_PORT: "65534",
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(tmp, "missing-preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: qualificationFile,
  });
  for (const key of [
    "LOCAL_AI_SOURCE_MODEL",
    "LOCAL_AI_BENCH_IMAGE",
    "LOCAL_AI_PRESET_MACBOOK_PRO_48G_BEST_MODEL",
  ]) {
    Reflect.deleteProperty(process.env, key);
  }
  __setTestSeams({ config: configSchema.freshConfig() });
  resetGlobals();
});

afterEach(() => {
  __resetTestSeams();
  resetGlobals();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  binDir = "";
  qualificationFile = "";
});

describe("#518 bench preset and vision qualification flags", () => {
  test("Q1: pinned experimental preset text output ends with the qualification line", async () => {
    pin("experimental");
    const { result, stdout } = await captureProcessStreams(() => runBench(["preset", REL, "text"]));
    expect(result).toBe(0);
    const lines = stdoutLines(stdout);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`Saved tuned launch profile for ${REL}`);
    expect(lines[1]).toMatch(/^machine=macbook-pro-48g mode=text ctx=\S+ build=\S+$/);
    expect(lines[2]).toMatch(/^profile=\S+ gen_tps=25 prompt_tps=-1$/);
    expect(lines[3]).toBe("qualification=experimental");
    expect(stdout.endsWith("\nqualification=experimental\n")).toBe(true);
  }, 20_000);

  test("Q2: pinned degraded preset JSON carries qualificationStage with the bench result", async () => {
    pin("degraded");
    const { result, stdout } = await captureProcessStreams(() =>
      runBench(["preset", REL, "text", "--json"]),
    );
    expect(result).toBe(0);
    const parsed = parseJsonRecord(stdout);
    expect(parsed["qualificationStage"]).toBe("degraded");
    expect(parsed["rel"]).toBe(REL);
    expect(typeof parsed["bestProfile"]).toBe("string");
    expect(Array.isArray(parsed["attempts"])).toBe(true);
  }, 20_000);

  test("Q3: pinned degraded vision text output ends with the qualification line", async () => {
    pin("degraded");
    const { result, stdout } = await captureProcessStreams(() => runBench(["vision", REL]));
    expect(result).toBe(0);
    const lines = stdoutLines(stdout);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`Saved vision bench record for ${REL}`);
    expect(lines[1]).toMatch(/^machine=macbook-pro-48g rel=\S+ ctx=\S+ build=\S+$/);
    expect(lines[2]).toBe("load_ms=300.00 image_encode_ms=120 prompt_tps=55.5 gen_tps=12.5");
    expect(lines[3]).toBe("qualification=degraded");
  }, 20_000);

  test("Q4: pinned experimental vision JSON carries qualificationStage with the bench result", async () => {
    pin("experimental");
    const { result, stdout } = await captureProcessStreams(() =>
      runBench(["vision", REL, "--json"]),
    );
    expect(result).toBe(0);
    const parsed = parseJsonRecord(stdout);
    expect(parsed["qualificationStage"]).toBe("experimental");
    expect(typeof parsed["mmproj"]).toBe("string");
    expect(typeof parsed["image"]).toBe("string");
  }, 20_000);

  test("C1: a validated pin adds no text line or JSON key to preset output", async () => {
    pin("validated");
    const text = await captureProcessStreams(() => runBench(["preset", REL, "text"]));
    expect(text.result).toBe(0);
    const lines = stdoutLines(text.stdout);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(`Saved tuned launch profile for ${REL}`);
    expect(lines[1]).toMatch(/^machine=/);
    expect(lines[2]).toMatch(/^profile=/);
    expect(text.stdout).not.toContain("qualification");

    const json = await captureProcessStreams(() => runBench(["preset", REL, "text", "--json"]));
    expect(json.result).toBe(0);
    const parsed = parseJsonRecord(json.stdout);
    expect("qualificationStage" in parsed).toBe(false);
  }, 20_000);

  test("C2: without an overrides file vision output carries no qualification flag", async () => {
    const text = await captureProcessStreams(() => runBench(["vision", REL]));
    expect(text.result).toBe(0);
    expect(text.stdout).not.toContain("qualification");

    const json = await captureProcessStreams(() => runBench(["vision", REL, "--json"]));
    expect(json.result).toBe(0);
    const parsed = parseJsonRecord(json.stdout);
    expect("qualificationStage" in parsed).toBe(false);
  }, 20_000);

  test("C3: a failed preset sweep never flags qualification even for an experimental pin", async () => {
    pin("experimental");
    writeFailingBenchBin();
    const { result, stdout, stderr } = await captureProcessStreams(() =>
      runBench(["preset", REL, "text"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain(`No successful benchmark profiles for ${REL}`);
    expect(stdout).not.toContain("qualification=");
  }, 20_000);
});
