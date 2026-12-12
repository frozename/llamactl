// Part of #557: osmos-api must itself be an executable regular file before a host is accepted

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

const dir = mkdtempSync(join(tmpdir(), "libosmos-binary-exec-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const STUB = "#!/bin/sh\nexit 0\n";

const modelsDir = join(dir, "models");
const REL = "DS/UD-IQ1_M/DS-UD-IQ1_M-00001-of-00005.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");
chmodSync(join(modelsDir, REL), 0o644);

const writeFile = (path: string, mode: number): void => {
  writeFileSync(path, STUB, { mode });
  chmodSync(path, mode);
};

const writeOsmosApi = (binaryDir: string, mode: number): string => {
  mkdirSync(binaryDir, { recursive: true });
  const binary = join(binaryDir, "osmos-api");
  writeFile(binary, mode);
  return binary;
};

const writeOsmosServe = (binaryDir: string): void => {
  mkdirSync(binaryDir, { recursive: true });
  writeFile(join(binaryDir, "osmos-serve"), 0o755);
};

const specFor = (binary: string): ModelHostSpecForEngine => ({
  engine: "libosmos",
  binary,
  endpoint: { host: "127.0.0.1", port: 8084 },
  hostedModels: [{ rel: REL }],
  extraArgs: ["--max-context", "65536"],
  timeoutSeconds: 60,
});

const expectOsmosApiRefusal = (binary: string): void => {
  const result = adapter!.validateSpec(specFor(binary));
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("osmos-api");
    expect(result.error).toContain("executable regular file");
    expect(result.error).not.toContain("osmos-serve");
  }
};

describe("libosmos osmos-api executable validation", () => {
  test("B1: validateSpec refuses a non-executable osmos-api", () => {
    const binaryDir = join(dir, "b1");
    const binary = writeOsmosApi(binaryDir, 0o644);
    writeOsmosServe(binaryDir);

    expectOsmosApiRefusal(binary);
  });

  test("B2: validateSpec refuses an osmos-api directory", () => {
    const binaryDir = join(dir, "b2");
    mkdirSync(join(binaryDir, "osmos-api"), { recursive: true });
    writeOsmosServe(binaryDir);

    expectOsmosApiRefusal(join(binaryDir, "osmos-api"));
  });

  test("B3: validateSpec follows an osmos-api symlink before checking executability", () => {
    const realDir = join(dir, "b3-real");
    const linkDir = join(dir, "b3-link");
    mkdirSync(realDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });
    const realBinary = join(realDir, "osmos-api-real");
    writeFile(realBinary, 0o644);
    writeOsmosServe(realDir);
    const binary = join(linkDir, "osmos-api");
    symlinkSync(realBinary, binary);

    expectOsmosApiRefusal(binary);
  });

  test("B4: validateSpec checks osmos-api before osmos-serve", () => {
    const binaryDir = join(dir, "b4");
    const binary = writeOsmosApi(binaryDir, 0o644);

    expectOsmosApiRefusal(binary);
  });

  test("G1: validateSpec accepts an executable osmos-api beside an executable osmos-serve", () => {
    const binaryDir = join(dir, "g1");
    const binary = writeOsmosApi(binaryDir, 0o755);
    writeOsmosServe(binaryDir);

    expect(adapter!.validateSpec(specFor(binary))).toEqual({ ok: true });
  });

  test("G2: validateSpec accepts an executable osmos-api behind a symlink", () => {
    const realDir = join(dir, "g2-real");
    const linkDir = join(dir, "g2-link");
    mkdirSync(realDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });
    const realBinary = join(realDir, "osmos-api-real");
    writeFile(realBinary, 0o755);
    writeOsmosServe(realDir);
    const binary = join(linkDir, "osmos-api");
    symlinkSync(realBinary, binary);

    expect(adapter!.validateSpec(specFor(binary))).toEqual({ ok: true });
  });

  test("G3: validateSpec keeps the binary-name refusal ahead of executability", () => {
    const binaryDir = join(dir, "g3");
    mkdirSync(binaryDir, { recursive: true });
    const binary = join(binaryDir, "osmos-serve");
    writeFile(binary, 0o644);

    expect(adapter!.validateSpec(specFor(binary))).toEqual({
      ok: false,
      error: "libosmos engine requires an existing absolute binary named osmos-api",
    });
  });

  test("G4: validateSpec keeps the hosted rel escape refusal ahead of executability", () => {
    const binaryDir = join(dir, "g4");
    const binary = writeOsmosApi(binaryDir, 0o644);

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
});
