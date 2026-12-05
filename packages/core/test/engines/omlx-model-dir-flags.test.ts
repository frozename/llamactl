// Part of #517

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelHostSpecForEngine } from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

const binaryDir = mkdtempSync(join(tmpdir(), "llamactl-omlx-model-dir-test-"));
const fakeBinary = join(binaryDir, "omlx");
writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const baseSpec: ModelHostSpecForEngine = {
  engine: "omlx",
  binary: fakeBinary,
  endpoint: { host: "127.0.0.1", port: 8094 },
  hostedModels: [{ rel: "mlx-community/Qwen3-8B-MLX-4bit" }],
  resources: { expectedMemoryGiB: 12 },
  extraArgs: ["--max-concurrent-requests", "4"],
  timeoutSeconds: 60,
};

afterAll(() => {
  rmSync(binaryDir, { recursive: true, force: true });
});

function specWithArgs(extraArgs: readonly string[]): ModelHostSpecForEngine {
  return { ...baseSpec, extraArgs: [...extraArgs] };
}

function validateArgs(extraArgs: readonly string[]): ReturnType<typeof ENGINES.omlx.validateSpec> {
  return ENGINES.omlx.validateSpec(specWithArgs(extraArgs));
}

function refusedError(extraArgs: readonly string[]): string {
  const result = validateArgs(extraArgs);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("validateSpec unexpectedly accepted the spec");
  return result.error;
}

function expectModelDirRefusal(extraArgs: readonly string[], flag: string): string {
  const error = refusedError(extraArgs);
  expect(error).toContain("--model-dir");
  expect(error).toContain(`cannot set ${flag} `);
  return error;
}

describe("#517 oMLX ModelHost extraArgs cannot override --model-dir", () => {
  test("R1 refuses the separate-token --model-dir form", () => {
    expectModelDirRefusal(
      ["--max-concurrent-requests", "4", "--model-dir", "/Volumes/models/all"],
      "--model-dir",
    );
  });

  test("R2 refuses the inline --model-dir form without echoing its value", () => {
    const error = expectModelDirRefusal(["--model-dir=/Volumes/models/all"], "--model-dir");
    expect(error).not.toContain("/Volumes/models/all");
  });

  test("R3 refuses a comma-list --model-dir value without echoing it", () => {
    const error = expectModelDirRefusal(["--model-dir=/a,/b"], "--model-dir");
    expect(error).not.toContain("/a,/b");
  });

  test.each([
    [["--model-di", "/x"], "--model-di"],
    [["--model-d", "/x"], "--model-d"],
    [["--model-di=/x"], "--model-di"],
  ] as const)("R4 refuses the argparse unique-prefix abbreviation", (extraArgs, flag) => {
    const error = expectModelDirRefusal(extraArgs, flag);
    expect(error).not.toContain("/x");
  });

  test("R5 scans every token rather than flag/value pairs", () => {
    expectModelDirRefusal(["--alias", "--model-dir", "/x"], "--model-dir");
  });

  test("G1 accepts the base spec", () => {
    expect(ENGINES.omlx.validateSpec(baseSpec)).toEqual({ ok: true });
  });

  test("G2 accepts a base-path override that does not relocate models", () => {
    expect(validateArgs(["--base-path", "/tmp/x"])).toEqual({ ok: true });
  });

  test.each([
    [["--max-concurrent-requests", "4"]],
    [["--memory-guard-gb", "20"]],
    [["--model-settings", "x"]],
    [["--hf-cache", "/x"]],
    [["--slot-save-path", "auto"]],
    [["--alias", "model-dir"]],
  ] as const)("G3 accepts lookalikes that are not --model-dir prefixes", (extraArgs) => {
    expect(validateArgs(extraArgs)).toEqual({ ok: true });
  });

  test("G4 accepts a bare double-dash token", () => {
    expect(validateArgs(["--"])).toEqual({ ok: true });
  });

  test("G5 buildBootCommand still emits exactly one --model-dir", async () => {
    const modelsDir = mkdtempSync(join(tmpdir(), "llamactl-omlx-models-"));
    try {
      await ENGINES.omlx.prepareLaunch?.(baseSpec, { LLAMACTL_MODELS_DIR: modelsDir });
      const built = ENGINES.omlx.buildBootCommand(baseSpec, {
        LLAMACTL_MODELS_DIR: modelsDir,
      });
      expect(built.args.filter((arg) => arg === "--model-dir")).toHaveLength(1);
    } finally {
      rmSync(modelsDir, { recursive: true, force: true });
    }
  });

  test("G6 keeps the binary refusal ahead of model-dir validation", () => {
    const result = ENGINES.omlx.validateSpec({
      ...baseSpec,
      binary: join(binaryDir, "missing-omlx"),
      extraArgs: ["--model-dir", "/x"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("validateSpec unexpectedly accepted the spec");
    expect(result.error).toContain("omlx binary not found");
    expect(result.error).not.toContain("cannot set");
  });
});
