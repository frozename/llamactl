// Part of #517: eval perf --launch model-source environment refusal docs slice.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#517 eval perf launch model-source env", () => {
  const evalPerfSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf.ts"));
  const sec = flat(sectionBody(/^### Measured load with --launch/) ?? "");
  const quoted = (text: string): string => `\`${text}\``;
  const ENV_NAMES = ["LLAMA_ARG_MODEL_URL", "LLAMA_ARG_HF_REPO", "LLAMA_ARG_DOCKER_REPO"];
  const REFUSAL_DOC =
    "--launch cannot run with <variable> set in the environment; llama-server reads it when -mu/-hf/-dr are missing from argv and would load an artifact other than --gguf";

  test("red r1: documents the refused names, placeholder refusal, and not-refused list", () => {
    expect(doc).toContain("### Measured load with --launch");
    for (const name of ENV_NAMES) {
      expect(sec, name).toContain(quoted(name));
    }
    expect(sec).toContain(quoted(REFUSAL_DOC));
    expect(sec).toContain("`LLAMA_ARG_MODEL` and `LLAMA_ARG_HF_FILE`");
  });

  test("red r2: cites the implementation symbols and CLI coverage", () => {
    expect(sec).toContain(
      "(`LAUNCH_MODEL_SOURCE_ENV` and `launchModelSourceEnvRefusal`, `packages/cli/src/commands/eval-perf-launch.ts`)",
    );
    expect(sec).toContain(
      "Coverage: `packages/cli/test/eval-perf-launch-model-source-env.test.ts`",
    );
  });

  test("red r3: prepareLaunch checks the environment after validation and before residency", () => {
    const body = enclosingBody(evalPerfSrc, "async function prepareLaunch(");
    const validateAt = body.indexOf("validateLaunch(");
    const envAt = body.indexOf("launchModelSourceEnvRefusal(");
    const residencyAt = body.indexOf("launchRefusal(input");
    const preflightAt = body.indexOf("preflightLaunch(");

    expect(validateAt).toBeGreaterThanOrEqual(0);
    expect(envAt).toBeGreaterThanOrEqual(0);
    expect(residencyAt).toBeGreaterThanOrEqual(0);
    expect(preflightAt).toBeGreaterThanOrEqual(0);
    expect(validateAt).toBeLessThan(envAt);
    expect(envAt).toBeLessThan(residencyAt);
    expect(residencyAt).toBeLessThan(preflightAt);
  });
});
