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
    writeModel(modelsDir, "present.picks");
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
    const refusedPicks = run(spec(REL, ["--max-context", "65536", "--picks", "absent.picks"]), env);
    const acceptedPicks = run(
      spec(REL, ["--max-context", "65536", "--picks", "present.picks"]),
      env,
    );

    expect(existsSync(runtimeDir)).toBe(false);
    expect(readdirSync(modelsDir)).toEqual(before);
    expect(refused).toEqual(missingModelResult("absent/absent.gguf"));
    expect(accepted).toEqual({ ok: true });
    expect(refusedPicks).toEqual({
      ok: false,
      error: "libosmos requires an existing --picks path: absent.picks",
    });
    expect(acceptedPicks).toEqual({ ok: true });
  });

  test("P9: refuses a missing relative --picks file", () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    const result = run(spec(REL, ["--max-context", "65536", "--picks", "absent.picks"]), {
      LLAMACTL_MODELS_DIR: modelsDir,
    });
    expect(result).toEqual({
      ok: false,
      error: "libosmos requires an existing --picks path: absent.picks",
    });
  });

  test("P10: refuses a relative --picks directory", () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    mkdirSync(join(modelsDir, "ranking-dir"), { recursive: true });
    const result = run(spec(REL, ["--max-context", "65536", "--picks", "ranking-dir"]), {
      LLAMACTL_MODELS_DIR: modelsDir,
    });
    expect(result).toEqual({
      ok: false,
      error:
        "libosmos requires --picks to be a regular file (osmos-serve reads it as a ranking file): ranking-dir",
    });
  });

  test("P11: refuses a missing absolute --dspark path", () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    const absentDspark = join(tmp, "absent-dspark-p11");
    rmSync(absentDspark, { recursive: true, force: true });
    const result = run(spec(REL, ["--max-context", "65536", "--dspark", absentDspark]), {
      LLAMACTL_MODELS_DIR: modelsDir,
    });
    expect(result).toEqual({
      ok: false,
      error: `libosmos requires an existing --dspark path: ${absentDspark}`,
    });
  });

  test("P12: refuses a regular file at --dspark", () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    writeModel(modelsDir, "dspark-file");
    const result = run(spec(REL, ["--max-context", "65536", "--dspark", "dspark-file"]), {
      LLAMACTL_MODELS_DIR: modelsDir,
    });
    expect(result).toEqual({
      ok: false,
      error:
        "libosmos requires --dspark to be a directory (osmos-serve loads the drafter from a directory): dspark-file",
    });
  });

  test("P13: follows a --picks symlink and refuses a directory target", () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    mkdirSync(join(modelsDir, "picks-target"), { recursive: true });
    symlinkSync(join(modelsDir, "picks-target"), join(modelsDir, "link"));
    const result = run(spec(REL, ["--max-context", "65536", "--picks=link"]), {
      LLAMACTL_MODELS_DIR: modelsDir,
    });
    expect(result).toEqual({
      ok: false,
      error:
        "libosmos requires --picks to be a regular file (osmos-serve reads it as a ranking file): link",
    });
  });

  test("P14: accepts existing file and directory assets", () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    writeModel(modelsDir, "ranking.picks");
    mkdirSync(join(modelsDir, "dspark-dir"), { recursive: true });
    writeFileSync(join(modelsDir, "dspark-dir", "dspark.json"), "");
    writeFileSync(join(modelsDir, "dspark-dir", "dspark.bin"), "");
    writeModel(tmp, "absolute-ranking.picks");
    const absolutePicks = join(tmp, "absolute-ranking.picks");
    const env: EngineBootEnv = { LLAMACTL_MODELS_DIR: modelsDir };

    const relativeAssets = run(
      spec(REL, ["--max-context", "65536", "--picks", "ranking.picks", "--dspark", "dspark-dir"]),
      env,
    );
    const absolutePicksResult = run(
      spec(REL, ["--max-context", "65536", `--picks=${absolutePicks}`]),
      env,
    );

    expect(relativeAssets).toEqual({ ok: true });
    expect(absolutePicksResult).toEqual({ ok: true });
  });

  test("P15: preflight reports the same asset error as prepareLaunch", async () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    const runtimeDir = join(tmp, "rt-p15");
    rmSync(runtimeDir, { recursive: true, force: true });
    const assetSpec = spec(REL, ["--max-context", "65536", "--picks", "absent.picks"]);
    const env: EngineBootEnv = {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
      workloadName: "pf-p15",
    };

    const result = run(assetSpec, env);
    let prepareMessage: string | null = null;
    try {
      await libosmosEngine.prepareLaunch!(assetSpec, env);
    } catch (error) {
      prepareMessage = error instanceof Error ? error.message : String(error);
    }
    if (prepareMessage === null) throw new Error("prepareLaunch accepted a missing --picks asset");

    expect(prepareMessage).toBe("libosmos requires an existing --picks path: absent.picks");
    expect(result).toEqual({ ok: false, error: prepareMessage });
  });

  test("P16: refuses invalid extraArgs with the same message as prepareLaunch", async () => {
    resetModelsDir();
    writeModel(modelsDir, REL);
    const runtimeDir = join(tmp, "rt-p16");
    rmSync(runtimeDir, { recursive: true, force: true });
    const badArgsSpec = spec(REL, []);
    const env: EngineBootEnv = {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
      workloadName: "pf-p16",
    };

    const result = run(badArgsSpec, env);
    let prepareMessage: string | null = null;
    try {
      await libosmosEngine.prepareLaunch!(badArgsSpec, env);
    } catch (error) {
      prepareMessage = error instanceof Error ? error.message : String(error);
    }
    if (prepareMessage === null) throw new Error("prepareLaunch accepted a missing --max-context");

    expect(prepareMessage).toBe("libosmos: --max-context is required");
    expect(result).toEqual({ ok: false, error: "libosmos: --max-context is required" });
    expect(existsSync(runtimeDir)).toBe(false);
  });
});
