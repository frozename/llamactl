/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void; prepareLaunch failure assertions must await it per the #557 test contract. */
// RED pins for #557: hosted model rels must stay inside the models dir at
// validation time, while existence remains a launch-time check.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type {
  EngineAdapter,
  EngineBootEnv,
  ModelHostSpecForEngine,
} from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

const adapter = (ENGINES as Record<string, EngineAdapter | undefined>)["libosmos"];

const dir = mkdtempSync(join(tmpdir(), "libosmos-model-rel-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const binary = join(dir, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(dir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const modelsDir = join(dir, "models");
const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");
writeFileSync(join(dir, "escape.gguf"), "");

const spec: ModelHostSpecForEngine = {
  engine: "libosmos",
  binary,
  endpoint: { host: "127.0.0.1", port: 8084 },
  hostedModels: [{ rel: REL }],
  extraArgs: ["--max-context", "65536"],
  timeoutSeconds: 60,
};

const expectEscapeRefusal = (result: { ok: true } | { ok: false; error: string }): void => {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("escapes models dir");
  }
};

describe("libosmos hosted model rel validation", () => {
  test("validateSpec refuses a hosted rel that climbs out of the models dir", () => {
    const result = adapter!.validateSpec({
      ...spec,
      hostedModels: [{ rel: "../escape.gguf" }],
    });
    expectEscapeRefusal(result);
  });

  test("validateSpec refuses a normalized hosted rel that escapes the models dir", () => {
    const result = adapter!.validateSpec({
      ...spec,
      hostedModels: [{ rel: "DeepSeek-V4.1-Flash-1017-GGUF/../../escape.gguf" }],
    });
    expectEscapeRefusal(result);
  });

  test("validateSpec refuses an absolute hosted rel", () => {
    const result = adapter!.validateSpec({
      ...spec,
      hostedModels: [{ rel: join(dir, "escape.gguf") }],
    });
    expectEscapeRefusal(result);
  });

  test("validateSpec reports the rel refusal before extraArgs errors", () => {
    const result = adapter!.validateSpec({
      ...spec,
      hostedModels: [{ rel: "../escape.gguf" }],
      extraArgs: [],
    });
    expectEscapeRefusal(result);
  });

  test("validateSpec accepts the shipped hosted rel", () => {
    expect(adapter!.validateSpec(spec)).toEqual({ ok: true });
  });

  test("validateSpec accepts a hosted rel that normalizes inside the models dir", () => {
    expect(
      adapter!.validateSpec({
        ...spec,
        hostedModels: [{ rel: "DeepSeek-V4.1-Flash-1017-GGUF/../models-local.gguf" }],
      }),
    ).toEqual({ ok: true });
  });

  test("validateSpec does not require the model file to exist", () => {
    expect(
      adapter!.validateSpec({
        ...spec,
        hostedModels: [{ rel: "Missing-Model/missing.gguf" }],
      }),
    ).toEqual({ ok: true });
  });

  test("prepareLaunch rejects a hosted rel that escapes the models dir", async () => {
    const env: EngineBootEnv = {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: join(dir, "rt"),
      workloadName: "libosmos-rel",
    };
    const escaping: ModelHostSpecForEngine = {
      ...spec,
      hostedModels: [{ rel: "../escape.gguf" }],
    };
    await expect(
      Promise.resolve().then(() => adapter!.prepareLaunch!(escaping, env)),
    ).rejects.toThrow("escapes models dir");
  });
});
