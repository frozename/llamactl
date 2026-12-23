// RED pins for #557: a --dspark directory is a DSpark drafter only when
// regular dspark.json and dspark.bin files are present inside it.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { EngineBootEnv, ModelHostSpecForEngine } from "../../src/engines/types.js";

import { libosmosEngine } from "../../src/engines/libosmos.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const tmp = mkdtempSync(join(tmpdir(), "llamactl-libosmos-dspark-files-"));
const modelsDir = join(tmp, "models");

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";

function spec(
  rel: string,
  extraArgs: string[] = ["--max-context", "65536"],
): ModelHostSpecForEngine {
  return {
    engine: "libosmos",
    binary: "/nonexistent/osmos-api",
    endpoint: { host: "127.0.0.1", port: 8085 },
    hostedModels: [{ rel }],
    extraArgs,
    timeoutSeconds: 60,
  };
}

function run(
  s: ModelHostSpecForEngine,
  env: EngineBootEnv,
): { ok: true } | { ok: false; error: string } | undefined {
  expect(typeof libosmosEngine.preflightLaunch).toBe("function");
  return libosmosEngine.preflightLaunch?.(s, env);
}

function writeModel(root: string, rel: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

writeModel(modelsDir, REL);

const validBinary = join(tmp, "valid-bin", "osmos-api");
mkdirSync(dirname(validBinary), { recursive: true });
writeFileSync(validBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(dirname(validBinary), "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

function dsparkSpec(value: string, extraArgs: string[] = []): ModelHostSpecForEngine {
  return spec(REL, ["--max-context", "65536", "--dspark", value, ...extraArgs]);
}

function dsparkFileError(file: "dspark.json" | "dspark.bin", value: string): string {
  return `libosmos requires --dspark to contain a regular ${file} file (osmos-serve loads the DSpark drafter from dspark.json and dspark.bin): ${value}`;
}

function bootEnv(runtimeDir?: string, workloadName?: string): EngineBootEnv {
  return {
    LLAMACTL_MODELS_DIR: modelsDir,
    ...(runtimeDir === undefined ? {} : { LLAMACTL_RUNTIME_DIR: runtimeDir }),
    ...(workloadName === undefined ? {} : { workloadName }),
  };
}

function resetEmptyDspark(): void {
  const path = join(modelsDir, "dspark-empty");
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
}

describe("#557 libosmos DSpark drafter files", () => {
  test("R1: refuses an empty --dspark directory for missing dspark.json", () => {
    resetEmptyDspark();
    const result = run(dsparkSpec("dspark-empty"), bootEnv());
    expect(result).toEqual({
      ok: false,
      error: dsparkFileError("dspark.json", "dspark-empty"),
    });
  });

  test("R2: refuses a directory holding only dspark.json for missing dspark.bin", () => {
    const value = "dspark-json-only";
    const path = join(modelsDir, value);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "dspark.json"), "");
    const result = run(dsparkSpec(value), bootEnv());
    expect(result).toEqual({ ok: false, error: dsparkFileError("dspark.bin", value) });
  });

  test("R3: checks dspark.json before dspark.bin", () => {
    const value = "dspark-bin-only";
    const path = join(modelsDir, value);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "dspark.bin"), "");
    const result = run(dsparkSpec(value), bootEnv());
    expect(result).toEqual({ ok: false, error: dsparkFileError("dspark.json", value) });
  });

  test("R4: refuses a directory at dspark.json even when dspark.bin is regular", () => {
    const value = "dspark-json-dir";
    const path = join(modelsDir, value);
    mkdirSync(join(path, "dspark.json"), { recursive: true });
    writeFileSync(join(path, "dspark.bin"), "");
    const result = run(dsparkSpec(value), bootEnv());
    expect(result).toEqual({ ok: false, error: dsparkFileError("dspark.json", value) });
  });

  test("R5: refuses a dangling symlink at dspark.bin", () => {
    const value = "dspark-bin-dangling";
    const path = join(modelsDir, value);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "dspark.json"), "");
    symlinkSync(join(path, "absent.bin"), join(path, "dspark.bin"));
    const result = run(dsparkSpec(value), bootEnv());
    expect(result).toEqual({ ok: false, error: dsparkFileError("dspark.bin", value) });
  });

  test("R6: names an absolute empty --dspark directory exactly as given", () => {
    const value = join(tmp, "abs-empty-drafter");
    rmSync(value, { recursive: true, force: true });
    mkdirSync(value, { recursive: true });
    const result = run(dsparkSpec(value), bootEnv());
    expect(result).toEqual({ ok: false, error: dsparkFileError("dspark.json", value) });
  });

  test("R7: names a normalizing --dspark path verbatim in the refusal", () => {
    resetEmptyDspark();
    const value = "sub/../dspark-empty";
    const result = run(dsparkSpec(value), bootEnv());
    expect(result).toEqual({ ok: false, error: dsparkFileError("dspark.json", value) });
  });

  test("R8: prepareLaunch refuses before replacing osmos.json", async () => {
    resetEmptyDspark();
    const runtimeDir = join(tmp, "rt-r8");
    rmSync(runtimeDir, { recursive: true, force: true });
    let prepareMessage: string | null = null;
    try {
      await libosmosEngine.prepareLaunch!(dsparkSpec("dspark-empty"), bootEnv(runtimeDir, "ds-r8"));
    } catch (error) {
      prepareMessage = error instanceof Error ? error.message : String(error);
    }
    expect(prepareMessage).toBe(
      "libosmos requires --dspark to contain a regular dspark.json file (osmos-serve loads the DSpark drafter from dspark.json and dspark.bin): dspark-empty",
    );
    expect(existsSync(join(runtimeDir, "workloads", "ds-r8", ".osmos", "osmos.json"))).toBe(false);
  });

  test("G1: accepts regular dspark files and maps the drafter budget", async () => {
    const value = "dspark-valid";
    const path = join(modelsDir, value);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "dspark.json"), "");
    writeFileSync(join(path, "dspark.bin"), "");

    expect(run(dsparkSpec(value), bootEnv())).toEqual({ ok: true });

    const runtimeDir = join(tmp, "rt-g1");
    rmSync(runtimeDir, { recursive: true, force: true });
    await libosmosEngine.prepareLaunch!(
      dsparkSpec(value, ["--budget", "80"]),
      bootEnv(runtimeDir, "ds-g1"),
    );
    const parsed = JSON.parse(
      readFileSync(join(runtimeDir, "workloads", "ds-g1", ".osmos", "osmos.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(parsed["drafter"]).toBe(resolve(modelsDir, value));
    expect(parsed["drafted_budget_gib"]).toBe(80);
  });

  test("G2: follows symlinks at dspark.json and dspark.bin", () => {
    const targetDir = join(tmp, "dspark-target-files");
    mkdirSync(targetDir, { recursive: true });
    const jsonTarget = join(targetDir, "target-dspark.json");
    const binTarget = join(targetDir, "target-dspark.bin");
    writeFileSync(jsonTarget, "");
    writeFileSync(binTarget, "");

    const value = "dspark-linked-files";
    const path = join(modelsDir, value);
    mkdirSync(path, { recursive: true });
    symlinkSync(jsonTarget, join(path, "dspark.json"));
    symlinkSync(binTarget, join(path, "dspark.bin"));

    expect(run(dsparkSpec(value), bootEnv())).toEqual({ ok: true });
  });

  test("G3: keeps the existing missing-path, kind, and escape refusals", () => {
    writeFileSync(join(modelsDir, "dspark-file"), "");

    expect(run(dsparkSpec("missing-dspark"), bootEnv())).toEqual({
      ok: false,
      error: "libosmos requires an existing --dspark path: missing-dspark",
    });
    expect(run(dsparkSpec("dspark-file"), bootEnv())).toEqual({
      ok: false,
      error:
        "libosmos requires --dspark to be a directory (osmos-serve loads the drafter from a directory): dspark-file",
    });

    const escaping = "sub/../../outside";
    expect(run(dsparkSpec(escaping), bootEnv())).toEqual({
      ok: false,
      error: `libosmos: --dspark path escapes models dir: ${escaping}`,
    });
    expect(libosmosEngine.validateSpec({ ...dsparkSpec(escaping), binary: validBinary })).toEqual({
      ok: false,
      error: `--dspark path escapes models dir: ${escaping}`,
    });
  });

  test("G4: accepts --picks alone with no --dspark", () => {
    writeFileSync(join(modelsDir, "ranking.picks"), "");
    const result = run(
      spec(REL, ["--max-context", "65536", "--picks", "ranking.picks"]),
      bootEnv(),
    );
    expect(result).toEqual({ ok: true });
  });
});
