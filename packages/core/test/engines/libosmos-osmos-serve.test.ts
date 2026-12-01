// Part of #557: osmos-api 934b51b9 tools/api/main.c execs <dirname(/proc/self/exe)>/osmos-serve and --engine is adapter-owned

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { EngineAdapter, ModelHostSpecForEngine } from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const adapter = (ENGINES as Record<string, EngineAdapter | undefined>)["libosmos"];

const dir = mkdtempSync(join(tmpdir(), "libosmos-osmos-serve-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const STUB = "#!/bin/sh\nexit 0\n";

const modelsDir = join(dir, "models");
const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");

const writeOsmosApi = (binaryDir: string): string => {
  mkdirSync(binaryDir, { recursive: true });
  const binary = join(binaryDir, "osmos-api");
  writeFileSync(binary, STUB, { mode: 0o755 });
  return binary;
};

const writeOsmosServe = (binaryDir: string, mode = 0o755): void => {
  const serve = join(binaryDir, "osmos-serve");
  writeFileSync(serve, STUB, { mode });
  chmodSync(serve, mode);
};

const specFor = (binary: string): ModelHostSpecForEngine => ({
  engine: "libosmos",
  binary,
  endpoint: { host: "127.0.0.1", port: 8084 },
  hostedModels: [{ rel: REL }],
  extraArgs: ["--max-context", "65536"],
  timeoutSeconds: 60,
});

const expectOsmosServeRefusal = (binary: string): void => {
  const result = adapter!.validateSpec(specFor(binary));
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("osmos-serve");
  }
};

describe("libosmos osmos-serve sibling validation", () => {
  test("R1: validateSpec refuses osmos-api when osmos-serve is absent", () => {
    const binaryDir = join(dir, "r1-a");
    const binary = writeOsmosApi(binaryDir);

    expectOsmosServeRefusal(binary);
  });

  test("R2: validateSpec refuses a non-executable osmos-serve", () => {
    const binaryDir = join(dir, "r2-a");
    const binary = writeOsmosApi(binaryDir);
    writeOsmosServe(binaryDir, 0o644);

    expectOsmosServeRefusal(binary);
  });

  test("R3: validateSpec refuses an osmos-serve directory", () => {
    const binaryDir = join(dir, "r3-a");
    const binary = writeOsmosApi(binaryDir);
    mkdirSync(join(binaryDir, "osmos-serve"));

    expectOsmosServeRefusal(binary);
  });

  test("R4: validateSpec resolves an osmos-api symlink before checking osmos-serve", () => {
    const realDir = join(dir, "r4-b");
    const linkDir = join(dir, "r4-c");
    const realBinary = writeOsmosApi(realDir);
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(realBinary, join(linkDir, "osmos-api"));
    writeOsmosServe(linkDir);

    expectOsmosServeRefusal(join(linkDir, "osmos-api"));
  });

  test("G1: validateSpec accepts a symlinked osmos-api when osmos-serve is beside its target", () => {
    const realDir = join(dir, "g1-b2");
    const linkDir = join(dir, "g1-d");
    const realBinary = writeOsmosApi(realDir);
    writeOsmosServe(realDir);
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(realBinary, join(linkDir, "osmos-api"));

    expect(adapter!.validateSpec(specFor(join(linkDir, "osmos-api")))).toEqual({ ok: true });
  });

  test("G2: validateSpec accepts osmos-api with an executable osmos-serve beside it", () => {
    const binaryDir = join(dir, "g2-a");
    const binary = writeOsmosApi(binaryDir);
    writeOsmosServe(binaryDir);

    expect(adapter!.validateSpec(specFor(binary))).toEqual({ ok: true });
  });

  test("G3: validateSpec keeps the hosted rel escape refusal ahead of osmos-serve", () => {
    const binaryDir = join(dir, "g3-a");
    const binary = writeOsmosApi(binaryDir);

    expect(
      adapter!.validateSpec({
        ...specFor(binary),
        hostedModels: [{ rel: "sub/../../x.gguf" }],
      }),
    ).toEqual({
      ok: false,
      error: "hostedModel rel escapes models dir: sub/../../x.gguf",
    });
  });

  test("G4: validateSpec keeps the osmos-api binary-name refusal ahead of osmos-serve", () => {
    const binaryDir = join(dir, "g4-a");
    mkdirSync(binaryDir, { recursive: true });
    const binary = join(binaryDir, "osmos-serve");
    writeFileSync(binary, STUB, { mode: 0o755 });

    expect(adapter!.validateSpec(specFor(binary))).toEqual({
      ok: false,
      error: "libosmos engine requires an existing absolute binary named osmos-api",
    });
  });
});
