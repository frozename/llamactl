// Part of #557: libosmos refuses a model whose GGUF general.architecture osmos-api 934b51b9 has no chat dialect for (tools/api/dialect.c: deepseek41, qwen4exp), before a prior host is reaped.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { EngineBootEnv, ModelHostSpecForEngine } from "../../src/engines/types.js";

import { libosmosEngine } from "../../src/engines/libosmos.js";
import fs from "../../src/safe-fs.js";

const tmp = fs.mkdtempSync(join(tmpdir(), "llamactl-libosmos-arch-"));
const modelsDir = join(tmp, "models");

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(modelsDir, { recursive: true, force: true });
  fs.mkdirSync(modelsDir, { recursive: true });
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

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value, 0);
  return out;
}

function u64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value), 0);
  return out;
}

function kvKey(key: string): Buffer {
  const bytes = Buffer.from(key, "utf8");
  return Buffer.concat([u64(bytes.length), bytes]);
}

function strKv(key: string, value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([kvKey(key), u32(8), u64(bytes.length), bytes]);
}

function u32Kv(key: string, n: number): Buffer {
  return Buffer.concat([kvKey(key), u32(4), u32(n)]);
}

function strArrayKv(key: string, items: string[]): Buffer {
  const encoded = items.map((item) => {
    const bytes = Buffer.from(item, "utf8");
    return Buffer.concat([u64(bytes.length), bytes]);
  });
  return Buffer.concat([kvKey(key), u32(9), u32(8), u64(items.length), ...encoded]);
}

function u32ArrayKv(key: string, items: number[]): Buffer {
  return Buffer.concat([
    kvKey(key),
    u32(9),
    u32(4),
    u64(items.length),
    ...items.map((item) => u32(item)),
  ]);
}

function scalarKv(key: string, type: number, value: Buffer): Buffer {
  return Buffer.concat([kvKey(key), u32(type), value]);
}

function u64ArrayKv(key: string, items: number[]): Buffer {
  return Buffer.concat([
    kvKey(key),
    u32(9),
    u32(10),
    u64(items.length),
    ...items.map((item) => u64(item)),
  ]);
}

function ggufHeader(version: number, kvs: Buffer[]): Buffer {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0x46554747, 0);
  header.writeUInt32LE(version, 4);
  header.writeBigUInt64LE(0n, 8);
  header.writeBigUInt64LE(BigInt(kvs.length), 16);
  return Buffer.concat([header, ...kvs]);
}

function writeModelBytes(rel: string, bytes: Buffer | string): void {
  const path = join(modelsDir, rel);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, bytes);
}

function writeArchitectureModel(architecture: string, version = 3): void {
  writeModelBytes(REL, ggufHeader(version, [strKv("general.architecture", architecture)]));
}

function preflight(rel: string): { ok: true } | { ok: false; error: string } | undefined {
  expect(typeof libosmosEngine.preflightLaunch).toBe("function");
  return libosmosEngine.preflightLaunch?.(spec(rel), { LLAMACTL_MODELS_DIR: modelsDir });
}

async function prepare(env: EngineBootEnv): Promise<void> {
  await libosmosEngine.prepareLaunch!(spec(REL), env);
}

const refusal = (rel: string, arch: string): string =>
  `libosmos requires a model whose GGUF general.architecture osmos-api has a chat dialect for (deepseek41, qwen4exp): ${rel} declares ${JSON.stringify(arch)}`;

describe("#557 libosmos model architecture", () => {
  test("A1: refuses a v3 glm4moe architecture", () => {
    writeArchitectureModel("glm4moe");
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "glm4moe") });
  });

  test("A2: refuses a v2 llama architecture", () => {
    writeArchitectureModel("llama", 2);
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "llama") });
  });

  test("A3: skips scalar and array metadata before the architecture", () => {
    writeModelBytes(
      REL,
      ggufHeader(3, [
        strKv("general.name", "x"),
        u32Kv("general.quantization_version", 2),
        strArrayKv("tokenizer.ggml.tokens", ["a", "bb", "ccc"]),
        u32ArrayKv("x.ids", [1, 2, 3]),
        strKv("general.architecture", "mimo2"),
      ]),
    );
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "mimo2") });
  });

  test("A3b: skips every scalar width and a u64 array before the architecture", () => {
    writeModelBytes(
      REL,
      ggufHeader(3, [
        scalarKv("s.u8", 0, Buffer.from([0xff])),
        scalarKv("s.i8", 1, Buffer.from([0xff])),
        scalarKv("s.u16", 2, Buffer.alloc(2, 0xff)),
        scalarKv("s.i16", 3, Buffer.alloc(2, 0xff)),
        scalarKv("s.u32", 4, Buffer.alloc(4, 0xff)),
        scalarKv("s.i32", 5, Buffer.alloc(4, 0xff)),
        scalarKv("s.f32", 6, Buffer.alloc(4, 0xff)),
        scalarKv("s.bool", 7, Buffer.from([1])),
        scalarKv("s.u64", 10, Buffer.alloc(8, 0xff)),
        scalarKv("s.i64", 11, Buffer.alloc(8, 0xff)),
        scalarKv("s.f64", 12, Buffer.alloc(8, 0xff)),
        u64ArrayKv("s.u64s", [1, 2, 3]),
        strKv("general.architecture", "glm4moe"),
      ]),
    );
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "glm4moe") });
  });

  test("A4: matches architectures exactly and case-sensitively", () => {
    writeArchitectureModel("DeepSeek41");
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "DeepSeek41") });
  });

  test("A5: follows a symlinked model rel before refusing the architecture", () => {
    const target = join(modelsDir, "wrong-arch-target.gguf");
    fs.writeFileSync(target, ggufHeader(3, [strKv("general.architecture", "glm4moe")]));
    const link = join(modelsDir, REL);
    fs.mkdirSync(dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "glm4moe") });
  });

  test("A6: prepareLaunch rejects a wrong architecture before writing osmos.json", async () => {
    writeArchitectureModel("glm4moe");
    const runtimeDir = join(tmp, "runtime");
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    const env: EngineBootEnv = {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
      workloadName: "arch-wl",
    };

    let thrown: unknown;
    try {
      await prepare(env);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(refusal(REL, "glm4moe"));
    expect(fs.existsSync(join(runtimeDir, "workloads", "arch-wl", ".osmos", "osmos.json"))).toBe(
      false,
    );
  });

  test("A10: prepareLaunch refuses a header without general.architecture before writing osmos.json", async () => {
    writeModelBytes(REL, ggufHeader(3, [strKv("general.name", "x")]));
    const runtimeDir = join(tmp, "runtime-a10");
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    const env: EngineBootEnv = {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
      workloadName: "arch-none",
    };

    let thrown: unknown;
    try {
      await prepare(env);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(refusal(REL, "(none)"));
    expect(fs.existsSync(join(runtimeDir, "workloads", "arch-none", ".osmos", "osmos.json"))).toBe(
      false,
    );
  });

  test("G1: accepts deepseek41", () => {
    writeArchitectureModel("deepseek41");
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("G2: accepts qwen4exp", () => {
    writeArchitectureModel("qwen4exp");
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("G3: accepts an empty file", () => {
    writeModelBytes(REL, "");
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("G4: accepts a short GGUF-looking file", () => {
    writeModelBytes(REL, "GGUF-fake");
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("G5: accepts non-GGUF bytes", () => {
    writeModelBytes(REL, "not a gguf file at all");
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("A7: refuses a header read in full that declares no general.architecture", () => {
    writeModelBytes(REL, ggufHeader(3, [strKv("general.name", "x")]));
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "(none)") });
  });

  test("G7: accepts a header truncated inside the architecture value", () => {
    const key = Buffer.from("general.architecture", "utf8");
    const truncatedKv = Buffer.concat([
      u64(key.length),
      key,
      u32(8),
      u64(20),
      Buffer.from("dee", "utf8"),
    ]);
    writeModelBytes(REL, ggufHeader(3, [truncatedKv]));
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("A8: refuses a non-string general.architecture", () => {
    const name = Buffer.from("glm4moe", "utf8");
    // Type u32, then bytes that would read as the string "glm4moe" if the type were ignored.
    const kv = Buffer.concat([kvKey("general.architecture"), u32(4), u64(name.length), name]);
    writeModelBytes(REL, ggufHeader(3, [kv]));
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "(none)") });
  });

  test("A9: refuses a header with zero metadata keys", () => {
    writeModelBytes(REL, ggufHeader(3, []));
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "(none)") });
  });

  test("preflight distinguishes an architecture ending at the scan limit from one byte past it", () => {
    const header = (padding: number): Buffer =>
      ggufHeader(3, [
        strKv("general.padding", "x".repeat(padding)),
        strKv("general.architecture", "glm4moe"),
      ]);
    const padding = (1 << 20) - header(0).length;
    writeModelBytes(REL, header(padding));
    expect(preflight(REL)).toEqual({ ok: false, error: refusal(REL, "glm4moe") });

    writeModelBytes(REL, header(padding + 1));
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("G10: stops scanning at 1 MiB and accepts an architecture past it", () => {
    writeModelBytes(
      REL,
      ggufHeader(3, [
        strKv("general.padding", "x".repeat(1 << 20)),
        strKv("general.architecture", "glm4moe"),
      ]),
    );
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("G11: accepts a header without general.architecture whose metadata runs past the 1 MiB scan", () => {
    writeModelBytes(
      REL,
      ggufHeader(3, [strKv("general.padding", "x".repeat(1 << 20)), strKv("general.name", "x")]),
    );
    expect(preflight(REL)).toEqual({ ok: true });
  });

  test("G8: prepareLaunch writes model and pack for an accepted architecture", async () => {
    writeArchitectureModel("deepseek41");
    const runtimeDir = join(tmp, "runtime-g8");
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    await prepare({
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
      workloadName: "arch-ok",
    });

    const config = JSON.parse(
      fs.readFileSync(join(runtimeDir, "workloads", "arch-ok", ".osmos", "osmos.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(config["model"]).toBe(join(modelsDir, REL));
    expect(config["pack"]).toBe(basename(REL, ".gguf"));
  });
});
