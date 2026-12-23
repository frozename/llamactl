// Pins existing Kapitsa adapter behaviour (no clock, sleep or network):
// M1 accepts only loopback or 0.0.0.0 endpoints, M2 rejects non-numeric ports,
// M3 splits extraArgs on "=" so --flag=value never matches a launch flag,
// M4 keeps the `${sep}` suffix on the models-dir prefix check and lets
// LLAMACTL_MODELS_DIR win over LLAMA_CPP_MODELS.
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelHostSpecForEngine } from "../../src/engines/types.js";

import { kapitsaEngine } from "../../src/engines/kapitsa.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

const dir = mkdtempSync(join(tmpdir(), "kapitsa-endpoint-paths-"));
const binary = join(dir, "kapitsa");
const models = join(dir, "models");
mkdirSync(join(models, "mlx", "qwen35b"), { recursive: true });
mkdirSync(join(dir, "models-evil", "x"), { recursive: true });
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const spec: ModelHostSpecForEngine = {
  engine: "kapitsa",
  binary,
  endpoint: { host: "127.0.0.1", port: 18200 },
  hostedModels: [{ rel: "mlx/qwen35b" }],
  extraArgs: [],
  timeoutSeconds: 60,
};

const ENDPOINT_ERROR = "kapitsa requires a loopback or 0.0.0.0 endpoint with a port";

describe("Kapitsa endpoint hosts, models-dir precedence and rel escape guard", () => {
  test("accepts every loopback and wildcard host", () => {
    for (const host of ["127.0.0.1", "::1", "localhost", "0.0.0.0"]) {
      expect(kapitsaEngine.validateSpec({ ...spec, endpoint: { host, port: 18200 } })).toEqual({
        ok: true,
      });
    }
  });

  test("rejects non-loopback hosts", () => {
    for (const host of ["192.168.1.20", "kapitsa.local"]) {
      expect(kapitsaEngine.validateSpec({ ...spec, endpoint: { host, port: 18200 } })).toEqual({
        ok: false,
        error: ENDPOINT_ERROR,
      });
    }
  });

  test("rejects a port that is not a number", () => {
    // The JSON round-trip is the only place the string port crosses the
    // boundary; the exported endpoint type must stay widened to number.
    const badSpec = JSON.parse(
      JSON.stringify({ ...spec, endpoint: { host: "127.0.0.1", port: "18200" } }),
    ) as ModelHostSpecForEngine;
    expect(kapitsaEngine.validateSpec(badSpec)).toEqual({ ok: false, error: ENDPOINT_ERROR });
  });

  test("lets non-launch --flag=value extraArgs through", () => {
    expect(
      kapitsaEngine.validateSpec({ ...spec, extraArgs: ["--context=32768", "--slots", "1"] }),
    ).toEqual({ ok: true });
  });

  test("throws when hostedModel rel escapes the models dir", () => {
    const env = { LLAMACTL_MODELS_DIR: models, LLAMACTL_RUNTIME_DIR: "/runtime" };
    for (const rel of ["mlx/../../outside", "../models-evil/x", "."]) {
      expect(() =>
        kapitsaEngine.buildBootCommand({ ...spec, hostedModels: [{ rel }] }, env),
      ).toThrow(/escapes models dir/);
    }
  });

  test("falls back to LLAMA_CPP_MODELS when LLAMACTL_MODELS_DIR is unset", () => {
    const boot = kapitsaEngine.buildBootCommand(spec, {
      LLAMA_CPP_MODELS: models,
      LLAMACTL_RUNTIME_DIR: "/runtime",
    });
    expect(boot.args[2]).toBe(join(models, "mlx", "qwen35b"));
  });

  test("gives LLAMACTL_MODELS_DIR precedence over LLAMA_CPP_MODELS", () => {
    const boot = kapitsaEngine.buildBootCommand(spec, {
      LLAMACTL_MODELS_DIR: models,
      LLAMA_CPP_MODELS: join(dir, "missing-root"),
      LLAMACTL_RUNTIME_DIR: "/runtime",
    });
    expect(boot.args[2]).toBe(join(models, "mlx", "qwen35b"));
  });

  test("pins KAPITSA_HOME under the runtime dir without a workload name", () => {
    const boot = kapitsaEngine.buildBootCommand(spec, {
      LLAMA_CPP_MODELS: models,
      LLAMACTL_RUNTIME_DIR: "/runtime",
    });
    expect(boot.envOverrides).toEqual({
      KAPITSA_NO_AUTO_UPDATE: "1",
      KAPITSA_HOME: join("/runtime", ".kapitsa"),
    });
  });
});
