// Part of #517
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { benchVision, type RunCli } from "../src/bench/runner.js";
import { benchVisionFile } from "../src/bench/store.js";
import { resolveEnv } from "../src/env.js";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "../src/safe-fs.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const TARGET_REL = "Fam/m.gguf";
type ModelSourceEnvName = "LLAMA_ARG_MODEL_URL" | "LLAMA_ARG_HF_REPO" | "LLAMA_ARG_DOCKER_REPO";
const MODEL_SOURCE_ENV_CASES: [ModelSourceEnvName][] = [
  ["LLAMA_ARG_MODEL_URL"],
  ["LLAMA_ARG_HF_REPO"],
  ["LLAMA_ARG_DOCKER_REPO"],
];
type SnapshotEnvName = ModelSourceEnvName | "LLAMA_ARG_MODEL";
const SNAPSHOT_ENV_NAMES: SnapshotEnvName[] = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
  "LLAMA_ARG_MODEL",
];

const MTMD_STDERR = [
  "llama-mtmd-cli: load time =  1234.56 ms",
  "llama-mtmd-cli: image slice encoded in 789.0 ms",
  "llama-mtmd-cli: prompt eval time =  50.25 ms per token (  55.5 tokens per second)",
  "llama-mtmd-cli: eval time =  100.0 ms per token (   10.2 tokens per second)",
].join("\n");

function makeVisionFixture(temp: ReturnType<typeof makeTempRuntime>): {
  env: NodeJS.ProcessEnv;
  resolved: ReturnType<typeof resolveEnv>;
  modelPath: string;
  mmprojPath: string;
} {
  const binDir = join(temp.devStorage, "bin");
  const env: NodeJS.ProcessEnv = {
    ...envForTemp(temp),
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_SRC: join(temp.devStorage, "missing-llama-cpp-src"),
  };
  const resolved = resolveEnv(env);
  mkdirSync(binDir, { recursive: true });
  const mtmd = join(binDir, "llama-mtmd-cli");
  writeFileSync(mtmd, "#!/bin/sh\nexit 0\n");
  chmodSync(mtmd, 0o755);
  const modelDir = join(temp.modelsDir, "Fam");
  mkdirSync(modelDir, { recursive: true });
  const modelPath = join(modelDir, "m.gguf");
  const mmprojPath = join(modelDir, "mmproj-x.gguf");
  writeFileSync(modelPath, "");
  writeFileSync(mmprojPath, "");
  return { env, resolved, modelPath, mmprojPath };
}

function makeCountingRunCli(): { runCli: RunCli; state: { calls: number } } {
  const state = { calls: 0 };
  const runCli: RunCli = () => {
    state.calls += 1;
    return Promise.resolve({ code: 0, stdout: "", stderr: MTMD_STDERR });
  };
  return { runCli, state };
}

function expectedRefusal(name: string): string {
  return `${name} is set in the environment; llama-mtmd-cli would take its model from it instead of ${TARGET_REL}, the rel the #517 exclusive residency-group gate checks`;
}

async function expectSuccessfulVision(
  fixture: ReturnType<typeof makeVisionFixture>,
): Promise<void> {
  const { runCli, state } = makeCountingRunCli();
  const result = await benchVision({ target: TARGET_REL, resolved: fixture.resolved, runCli });
  expect("error" in result).toBe(false);
  if ("error" in result) throw new Error(`unexpected benchVision error: ${result.error}`);
  expect(result.rel).toBe(TARGET_REL);
  expect(state.calls).toBe(1);
}

describe("#517 bench vision model-source environment refusals", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let envSnapshot: [SnapshotEnvName, string | undefined][];

  beforeEach(() => {
    temp = makeTempRuntime();
    envSnapshot = SNAPSHOT_ENV_NAMES.map((name): [SnapshotEnvName, string | undefined] => [
      name,
      process.env[name],
    ]);
    for (const name of SNAPSHOT_ENV_NAMES) {
      Reflect.deleteProperty(process.env, name);
    }
  });

  afterEach(() => {
    for (const [name, value] of envSnapshot) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    temp.cleanup();
  });

  test.each(MODEL_SOURCE_ENV_CASES)(
    "refuses before the reference image when %s is set",
    async (name) => {
      const fixture = makeVisionFixture(temp);
      const { runCli, state } = makeCountingRunCli();
      process.env[name] = "org/other-model";

      const result = await benchVision({
        target: TARGET_REL,
        resolved: fixture.resolved,
        runCli,
      });

      const error = expectedRefusal(name);
      expect(result).toEqual({ error });
      expect(state.calls).toBe(0);
      expect("error" in result ? result.error : "").not.toContain("org/other-model");
      expect(
        existsSync(
          join(fixture.resolved.LOCAL_AI_RUNTIME_DIR, "bench-assets", "reference-1x1.png"),
        ),
      ).toBe(false);
      expect(existsSync(benchVisionFile(fixture.resolved))).toBe(false);
    },
  );

  test("holds a vision launch until the runner settles and honors a last-minute refusal", async () => {
    const { resolved } = makeVisionFixture(temp);
    const events: string[] = [];
    const runCli: RunCli = () => {
      events.push("run");
      return Promise.resolve({ code: 0, stdout: "", stderr: MTMD_STDERR });
    };
    const options = { target: TARGET_REL, resolved, runCli };
    const refused = await benchVision({ ...options, launchRefusal: () => "busy" });
    expect(refused).toEqual({ error: "busy" });
    const result = await benchVision({
      ...options,
      launchRefusal: (rel, lease) => {
        if (!lease) throw new Error("missing launch lease");
        events.push(rel);
        lease.release = (): void => {
          events.push("released");
        };
        return null;
      },
    });
    expect("error" in result).toBe(false);
    expect(events).toEqual([TARGET_REL, "run", "released"]);
  });

  test("names LLAMA_ARG_MODEL_URL before later model-source variables", async () => {
    const fixture = makeVisionFixture(temp);
    const { runCli, state } = makeCountingRunCli();
    process.env["LLAMA_ARG_DOCKER_REPO"] = "org/docker-model";
    process.env["LLAMA_ARG_MODEL_URL"] = "org/url-model";

    const result = await benchVision({
      target: TARGET_REL,
      resolved: fixture.resolved,
      runCli,
    });

    expect(result).toEqual({ error: expectedRefusal("LLAMA_ARG_MODEL_URL") });
    expect(state.calls).toBe(0);
  });

  test("keeps the missing-mmproj refusal ahead of the model-source environment refusal", async () => {
    const fixture = makeVisionFixture(temp);
    const { runCli, state } = makeCountingRunCli();
    unlinkSync(fixture.mmprojPath);
    process.env["LLAMA_ARG_HF_REPO"] = "org/other-model";

    const result = await benchVision({
      target: TARGET_REL,
      resolved: fixture.resolved,
      runCli,
    });

    expect(result).toEqual({
      error: `No mmproj sibling found for ${TARGET_REL}; vision bench requires a multimodal projector`,
    });
    expect(state.calls).toBe(0);
  });

  test("treats an empty LLAMA_ARG_HF_REPO as unset", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "";
    await expectSuccessfulVision(makeVisionFixture(temp));
  });

  test("allows LLAMA_ARG_MODEL because the explicit argv model overrides it", async () => {
    process.env["LLAMA_ARG_MODEL"] = "/elsewhere/x.gguf";
    await expectSuccessfulVision(makeVisionFixture(temp));
  });

  test("allows LLAMA_ARG_MMPROJ_URL because it names only the projector source", async () => {
    const originalMmprojUrl = process.env["LLAMA_ARG_MMPROJ_URL"];
    try {
      process.env["LLAMA_ARG_MMPROJ_URL"] = "https://example.invalid/p.gguf";
      await expectSuccessfulVision(makeVisionFixture(temp));
    } finally {
      if (originalMmprojUrl === undefined) delete process.env["LLAMA_ARG_MMPROJ_URL"];
      else process.env["LLAMA_ARG_MMPROJ_URL"] = originalMmprojUrl;
    }
  });
});
