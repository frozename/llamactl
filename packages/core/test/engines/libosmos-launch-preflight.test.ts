// RED pins for #557: libosmos launch preflight validates the hosted model
// file without writing runtime state or consulting the engine binary.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { EngineBootEnv, ModelHostSpecForEngine } from "../../src/engines/types.js";

import { libosmosEngine } from "../../src/engines/libosmos.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const tmp = mkdtempSync(join(tmpdir(), "llamactl-libosmos-preflight-"));
const modelsDir = join(tmp, "models");

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";

function spec(rel: string): ModelHostSpecForEngine {
  return {
    engine: "libosmos",
    binary: "/nonexistent/osmos-api",
    endpoint: { host: "127.0.0.1", port: 8085 },
    hostedModels: [{ rel }],
    extraArgs: ["--max-context", "65536"],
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

function resetDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

function resetModelsDir(): void {
  resetDir(modelsDir);
}

function writeModel(root: string, rel: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

function missingModelResult(rel: string): { ok: false; error: string } {
  return { ok: false, error: `libosmos requires an existing model file: ${rel}` };
}

describe("#557 libosmos launch preflight", () => {
  test("P1: refuses a rel missing under LLAMACTL_MODELS_DIR", () => {
    resetModelsDir();
    const result = run(spec(REL), { LLAMACTL_MODELS_DIR: modelsDir });
    expect(result).toEqual(missingModelResult(REL));
  });

  test("P2: refuses a directory at the rel path", () => {
    resetModelsDir();
    mkdirSync(join(modelsDir, REL), { recursive: true });
    const result = run(spec(REL), { LLAMACTL_MODELS_DIR: modelsDir });
    expect(result).toEqual(missingModelResult(REL));
  });

  test("P3: refuses a dangling symlink at the rel path", () => {
    resetModelsDir();
    const link = join(modelsDir, REL);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(modelsDir, "absent-target.gguf"), link);
    const result = run(spec(REL), { LLAMACTL_MODELS_DIR: modelsDir });
    expect(result).toEqual(missingModelResult(REL));
  });

  test("P4: accepts a regular file at the rel path", () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    const result = run(spec(REL), { LLAMACTL_MODELS_DIR: modelsDir });
    expect(result).toEqual({ ok: true });
  });

  test("P5: refuses when no models dir env var is set", () => {
    resetModelsDir();
    const result = run(spec(REL), {});
    expect(result).toEqual({
      ok: false,
      error: "libosmos requires LLAMACTL_MODELS_DIR or LLAMA_CPP_MODELS",
    });
  });

  test("P6: models dir precedence matches writeOsmosJson", () => {
    const cppModelsDir = join(tmp, "cpp-models");
    resetModelsDir();
    resetDir(cppModelsDir);
    writeModel(cppModelsDir, REL);

    const precedenceRefusal = run(spec(REL), {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMA_CPP_MODELS: cppModelsDir,
    });
    expect(precedenceRefusal).toEqual(missingModelResult(REL));

    writeModel(modelsDir, REL);
    const explicitModels = run(spec(REL), {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMA_CPP_MODELS: cppModelsDir,
    });
    expect(explicitModels).toEqual({ ok: true });

    const cppOnly = run(spec(REL), { LLAMA_CPP_MODELS: cppModelsDir });
    expect(cppOnly).toEqual({ ok: true });
  });

  test("P7: refuses a rel that escapes the models dir after normalization", () => {
    resetModelsDir();
    writeFileSync(join(tmp, "outside.gguf"), "");
    const rel = "sub/../../outside.gguf";
    const result = run(spec(rel), { LLAMACTL_MODELS_DIR: modelsDir });
    expect(result).toEqual({
      ok: false,
      error: "hostedModel rel escapes models dir: sub/../../outside.gguf",
    });
  });

  test("P8: preflight writes no runtime or models-dir state", () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    const runtimeDir = join(tmp, "rt");
    rmSync(runtimeDir, { recursive: true, force: true });
    const env: EngineBootEnv = {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
      workloadName: "pf",
    };
    const before = readdirSync(modelsDir);

    const refused = run(spec("absent/absent.gguf"), env);
    const accepted = run(spec(REL), env);

    expect(existsSync(runtimeDir)).toBe(false);
    expect(readdirSync(modelsDir)).toEqual(before);
    expect(refused).toEqual(missingModelResult("absent/absent.gguf"));
    expect(accepted).toEqual({ ok: true });
  });
});
