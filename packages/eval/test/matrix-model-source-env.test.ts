// Part of #517: managed matrix boots must not inherit a model-source env var.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ensureModelServing,
  listCellRows,
  type ModelSpec,
  runMatrix,
  type WorkloadEval,
} from "../src/index.js";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const SOURCE_ENV_ERROR_SUFFIX =
  "the managed llama-server takes its model from gguf_path, the artifact the #517 exclusive residency-group gate checks";

const ENV_KEYS = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
  "LLAMA_ARG_MODEL",
  "LLAMA_ARG_HF_FILE",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const SOURCE_ENV_CASES: [EnvKey, string][] = [
  ["LLAMA_ARG_HF_REPO", "org/GLM-GGUF:Q4_K_M"],
  ["LLAMA_ARG_MODEL_URL", "https://example.invalid/glm.gguf"],
  ["LLAMA_ARG_DOCKER_REPO", "ai/glm"],
];

const servers: ReturnType<typeof Bun.serve>[] = [];
const dirs: string[] = [];
const savedEnv = new Map<EnvKey, string | undefined>();

beforeEach(() => {
  savedEnv.clear();
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    Reflect.deleteProperty(process.env, key);
  }
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  await Promise.all(servers.map((server) => server.stop(true)));
  servers.length = 0;
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-model-source-env-"));
  dirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = server.port!;
  await server.stop(true);
  return port;
}

async function fakeManagedModel(
  name: string,
  overrides: Partial<ModelSpec> = {},
): Promise<{ model: ModelSpec; marker: string }> {
  const dir = tempDir();
  const marker = join(dir, "engine-spawned.marker");
  const script = join(dir, "fake-server.sh");
  writeFileSync(script, `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 1\n`);
  chmodSync(script, 0o755);
  const port = await freePort();
  return {
    marker,
    model: {
      name,
      gguf_path: join(dir, "decoy.gguf"),
      quant: "Q4",
      family: "test",
      size_params: "1b",
      host: "127.0.0.1",
      port,
      extra_args: [],
      managed: true,
      binary: script,
      ...overrides,
    },
  };
}

function startHealthServer(): ReturnType<typeof Bun.serve> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req): Response {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/health") {
        return new Response("ok");
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return server;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error: unknown) {
    return error;
  }
}

function minimalWorkload(name: string, dir: string): WorkloadEval {
  const corpusPath = join(dir, "corpus.jsonl");
  writeFileSync(corpusPath, `${JSON.stringify({ prompt: "q", label: "yes" })}\n`);
  return {
    name,
    corpus_path: corpusPath,
    prompt_builder: () => ({ messages: [{ role: "user", content: "q" }] }),
    scorer: () => ({ metrics: { exact_match: 1 }, prediction: "yes", gold: "yes" }),
  };
}

function expectedSourceEnvError(name: string, envVar: string): string {
  return `eval matrix: model ${name} cannot boot with ${envVar} set in the environment; ${SOURCE_ENV_ERROR_SUFFIX}`;
}

function expectedSourceFlagError(name: string, flag: string): string {
  return `eval matrix: model ${name} start_args/extra_args cannot carry ${flag}; ${SOURCE_ENV_ERROR_SUFFIX}`;
}

function launchRefusalSpy(): {
  calls: string[];
  spy: (model: ModelSpec) => string | null;
} {
  const calls: string[] = [];
  return {
    calls,
    spy: (model: ModelSpec): string | null => {
      calls.push(model.name);
      return null;
    },
  };
}

describe("matrix model source environment (#517)", () => {
  // Kills: letting llama.cpp's environment-selected artifact replace the gated gguf_path.
  test.each(SOURCE_ENV_CASES)("R1 a managed boot refuses when %s is set", async (envVar, value) => {
    process.env[envVar] = value;
    const { model, marker } = await fakeManagedModel(`source-env-${envVar.toLowerCase()}`);
    const { calls, spy } = launchRefusalSpy();

    const error = await rejectionOf(ensureModelServing(model, { launchRefusal: spy }));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(expectedSourceEnvError(model.name, envVar));
    expect(existsSync(marker)).toBe(false);
    expect(calls).toEqual([]);
  });

  // Kills: echoing operator-controlled env values into the refusal text.
  test("R2 the refusal names the variable without disclosing its value", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "org/secret-repo-value";
    const { model, marker } = await fakeManagedModel("source-env-secret");
    const { calls, spy } = launchRefusalSpy();

    const error = await rejectionOf(ensureModelServing(model, { launchRefusal: spy }));

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toBe(expectedSourceEnvError(model.name, "LLAMA_ARG_HF_REPO"));
    expect(message).toContain("LLAMA_ARG_HF_REPO");
    expect(message).not.toContain("secret-repo-value");
    expect(existsSync(marker)).toBe(false);
    expect(calls).toEqual([]);
  });

  // Kills: runMatrix not routing the managed boot env refusal into the cell error row.
  test("R3 runMatrix records the model-source env refusal as the cell boot error", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "org/GLM-GGUF:Q4_K_M";
    const { model, marker } = await fakeManagedModel("source-env-runmatrix");
    const dir = tempDir();
    const workload = minimalWorkload("source-env-workload", dir);
    const db = new Database(":memory:");
    const { calls, spy } = launchRefusalSpy();
    const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await runMatrix({
        models: [model],
        workloads: [workload],
        db,
        launchRefusal: spy,
      });

      expect(result.cellsWritten).toBe(1);
      const rows = listCellRows(db, { run_id: result.runId });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.errors).toBe(1);
      const metrics = JSON.parse(rows[0]?.per_class_metrics_json ?? "{}") as Record<
        string,
        unknown
      >;
      expect(Object.keys(metrics)).toEqual(["error"]);
      expect(String(metrics["error"])).toContain(
        "cannot boot with LLAMA_ARG_HF_REPO set in the environment",
      );
      expect(existsSync(marker)).toBe(false);
      expect(calls).toEqual([]);
    } finally {
      warnSpy.mockRestore();
      db.close();
    }
  });

  // Kills: rejecting variables that the boot's own -m wins over or that have no repo to use.
  test("G1 LLAMA_ARG_MODEL and a repo-less LLAMA_ARG_HF_FILE do not block the boot", async () => {
    process.env["LLAMA_ARG_MODEL"] = "/elsewhere/x.gguf";
    process.env["LLAMA_ARG_HF_FILE"] = "x.gguf";
    const { model, marker } = await fakeManagedModel("source-env-non-selectors");
    const { calls, spy } = launchRefusalSpy();

    const error = await rejectionOf(ensureModelServing(model, { launchRefusal: spy }));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("exited before /health came up");
    expect(existsSync(marker)).toBe(true);
    expect(calls).toEqual([model.name]);
  });

  // Kills: treating empty llama.cpp env values as if they selected another artifact.
  test("G2 empty source env values do not block the boot", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "";
    process.env["LLAMA_ARG_MODEL_URL"] = "";
    process.env["LLAMA_ARG_DOCKER_REPO"] = "";
    const { model, marker } = await fakeManagedModel("source-env-empty-values");
    const { calls, spy } = launchRefusalSpy();

    const error = await rejectionOf(ensureModelServing(model, { launchRefusal: spy }));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("exited before /health came up");
    expect(existsSync(marker)).toBe(true);
    expect(calls).toEqual([model.name]);
  });

  // Kills: moving the env validation before the /health adoption probe.
  test("G3 an already-serving engine is adopted without the source-env check", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "org/GLM-GGUF:Q4_K_M";
    const server = startHealthServer();
    const { model, marker } = await fakeManagedModel("source-env-adopted", {
      port: server.port!,
    });

    const boot = await ensureModelServing(model);

    expect(boot).toEqual({ owned: false, proc: null });
    expect(existsSync(marker)).toBe(false);
  });

  // Kills: placing the env check before the existing source-flag validation.
  test("G4 a source flag still wins the refusal ordering when source env is set", async () => {
    process.env["LLAMA_ARG_HF_REPO"] = "org/GLM-GGUF:Q4_K_M";
    const { model, marker } = await fakeManagedModel("source-env-flag-order", {
      extra_args: ["-m", "/x.gguf"],
    });
    const { calls, spy } = launchRefusalSpy();

    const error = await rejectionOf(ensureModelServing(model, { launchRefusal: spy }));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(expectedSourceFlagError(model.name, "-m"));
    expect(existsSync(marker)).toBe(false);
    expect(calls).toEqual([]);
  });
});
