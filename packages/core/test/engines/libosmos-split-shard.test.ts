// Part of #557
/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void; prepareLaunch failure assertions must await it per the #557 test contract. */
// RED pins for #557: a split GGUF hosted rel must name the first shard at
// validation and launch time, while non-split names stay plain files.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type {
  EngineAdapter,
  EngineBootEnv,
  ModelHostSpecForEngine,
} from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const adapter = (ENGINES as Record<string, EngineAdapter | undefined>)["libosmos"];

const dir = mkdtempSync(join(tmpdir(), "libosmos-split-shard-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const binary = join(dir, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(dir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const modelsDir = join(dir, "models");
const FIRST =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
const SECOND =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00002-of-00005.gguf";
mkdirSync(dirname(join(modelsDir, FIRST)), { recursive: true });
writeFileSync(join(modelsDir, FIRST), "");
writeFileSync(join(modelsDir, SECOND), "");

const spec: ModelHostSpecForEngine = {
  engine: "libosmos",
  binary,
  endpoint: { host: "127.0.0.1", port: 8084 },
  hostedModels: [{ rel: FIRST }],
  extraArgs: ["--max-context", "65536"],
  timeoutSeconds: 60,
};

const validationSpec = (rel: string): ModelHostSpecForEngine => ({
  ...spec,
  hostedModels: [{ rel }],
});

const expectFirstShardRefusal = (rel: string): void => {
  const result = adapter!.validateSpec(validationSpec(rel));
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("first shard");
  }
};

describe("libosmos split GGUF shard validation", () => {
  test("S1: validateSpec refuses the second split shard", () => {
    expectFirstShardRefusal(SECOND);
  });

  test("S2: validateSpec refuses the last split shard", () => {
    expectFirstShardRefusal(
      "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00005-of-00005.gguf",
    );
  });

  test("S3: validateSpec refuses a split shard count of zero", () => {
    expectFirstShardRefusal(
      "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00000.gguf",
    );
  });

  test("S4: prepareLaunch refuses a non-first split shard before writing osmos.json", async () => {
    const runtimeDir = join(dir, "rt-s4");
    const env: EngineBootEnv = {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
      workloadName: "libosmos-s4",
    };
    await expect(
      Promise.resolve().then(() => adapter!.prepareLaunch!(validationSpec(SECOND), env)),
    ).rejects.toThrow("first shard");
    expect(existsSync(join(runtimeDir, "workloads", "libosmos-s4", ".osmos", "osmos.json"))).toBe(
      false,
    );
  });

  test("S5: libosmos worker doc pins first-shard split GGUF selection", () => {
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const doc = readFileSync(join(repoRoot, "docs/libosmos-worker.md"), "utf8").replaceAll(
      /\s+/g,
      " ",
    );
    expect(doc).toContain("first shard");
    expect(doc).toContain("`-00001-of-NNNNN.gguf`");
  });

  test("G1: validateSpec accepts the first split shard", () => {
    expect(adapter!.validateSpec(spec)).toEqual({ ok: true });
  });

  test("G2: validateSpec accepts an unsplit GGUF rel", () => {
    expect(adapter!.validateSpec(validationSpec("Plain-GGUF/plain-model.gguf"))).toEqual({
      ok: true,
    });
  });

  test("G3: validateSpec accepts a non-five-digit shard-like name as a plain file", () => {
    expect(adapter!.validateSpec(validationSpec("Odd-GGUF/X-2-of-5.gguf"))).toEqual({
      ok: true,
    });
  });

  test("G4: validateSpec reports model dir escape before split shard shape", () => {
    const result = adapter!.validateSpec(validationSpec("sub/../../X-00002-of-00005.gguf"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("escapes models dir");
      expect(result.error).not.toContain("first shard");
    }
  });
});
