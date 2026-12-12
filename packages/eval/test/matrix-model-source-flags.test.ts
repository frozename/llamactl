// Part of #517: managed matrix boots must not override the model source.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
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

const SOURCE_FLAG_ERROR_SUFFIX =
  "the managed llama-server takes its model from gguf_path, the artifact the #517 exclusive residency-group gate checks";

const servers: ReturnType<typeof Bun.serve>[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop(true)));
  servers.length = 0;
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-model-source-flags-"));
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

function expectedSourceFlagError(name: string, flag: string): string {
  return `eval matrix: model ${name} start_args/extra_args cannot carry ${flag}; ${SOURCE_FLAG_ERROR_SUFFIX}`;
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

async function expectSourceFlagRefusal(
  model: ModelSpec,
  marker: string,
  flag: string,
): Promise<void> {
  const calls: string[] = [];
  const launchRefusal = (m: ModelSpec): string | null => {
    calls.push(m.name);
    return null;
  };

  const error = await rejectionOf(ensureModelServing(model, { launchRefusal }));

  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(expectedSourceFlagError(model.name, flag));
  expect(existsSync(marker)).toBe(false);
  expect(calls).toEqual([]);
}

describe("matrix model source flags (#517)", () => {
  // Kills: scanning only gguf_path while a repeated -m silently retargets the managed server.
  test("R1 extra_args cannot carry -m", async () => {
    const { model, marker } = await fakeManagedModel("source-flag-m", {
      extra_args: ["-m", "/elsewhere/GLM-5.3-Flash.gguf"],
    });

    await expectSourceFlagRefusal(model, marker, "-m");
  });

  // Kills: missing start_args in the scan or missing inline --flag=value stripping.
  test("R2 start_args cannot carry inline --model=value", async () => {
    const { model, marker } = await fakeManagedModel("source-flag-model-inline", {
      start_args: ["--model=/elsewhere/GLM.gguf"],
      extra_args: [],
    });

    await expectSourceFlagRefusal(model, marker, "--model");
  });

  // Kills: dropping llama.cpp's underscore normalisation for long options.
  test("R3 --hf_repo is reported as --hf-repo", async () => {
    const { model, marker } = await fakeManagedModel("source-flag-hf-repo", {
      extra_args: ["--hf_repo", "org/GLM-GGUF"],
    });

    await expectSourceFlagRefusal(model, marker, "--hf-repo");
  });

  // Kills: dropping any model-source spelling llama.cpp accepts instead of -m.
  test.each(["-mu", "--model-url", "-hf", "-hfr", "-dr", "--docker-repo"])(
    "R4 extra_args cannot carry %s",
    async (flag) => {
      const { model, marker } = await fakeManagedModel(`source-flag-${flag}`, {
        extra_args: [flag, "org/GLM-GGUF"],
      });

      await expectSourceFlagRefusal(model, marker, flag);
    },
  );

  // Kills: a parser that skips option values instead of matching every token exactly.
  test("R5 the scan is token-wise even when -m is another flag's value", async () => {
    const { model, marker } = await fakeManagedModel("source-flag-tokenwise", {
      extra_args: ["--alias", "-m"],
    });

    await expectSourceFlagRefusal(model, marker, "-m");
  });

  // Kills: runMatrix not routing the managed boot rejection into the cell error row.
  test("R6 runMatrix records the model-source refusal as the cell boot error", async () => {
    const { model, marker } = await fakeManagedModel("source-flag-runmatrix", {
      extra_args: ["-m", "/x.gguf"],
    });
    const dir = tempDir();
    const workload = minimalWorkload("source-flag-workload", dir);
    const db = new Database(":memory:");
    const calls: string[] = [];
    const launchRefusal = (m: ModelSpec): string | null => {
      calls.push(m.name);
      return null;
    };
    const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await runMatrix({
        models: [model],
        workloads: [workload],
        db,
        launchRefusal,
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
      expect(String(metrics["error"])).toContain("cannot carry -m");
      expect(existsSync(marker)).toBe(false);
      expect(calls).toEqual([]);
    } finally {
      warnSpy.mockRestore();
      db.close();
    }
  });

  // Kills: widening the source-flag list to llama.cpp lookalikes that do not select the model artifact.
  test("G1 model-source lookalikes still reach the gate and spawn", async () => {
    const { model, marker } = await fakeManagedModel("source-flag-lookalikes", {
      extra_args: ["--model-draft", "/d.gguf", "-md", "/d.gguf", "--alias", "x", "-ngl", "99"],
    });
    const calls: string[] = [];
    const launchRefusal = (m: ModelSpec): string | null => {
      calls.push(m.name);
      return null;
    };

    const error = await rejectionOf(ensureModelServing(model, { launchRefusal }));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("exited before /health came up");
    expect(existsSync(marker)).toBe(true);
    expect(calls).toEqual([model.name]);
  });

  // Kills: moving the source-flag validation before the /health adoption probe.
  test("G2 an already-serving engine is adopted without the source-flag check", async () => {
    const server = startHealthServer();
    const { model, marker } = await fakeManagedModel("source-flag-adopted", {
      port: server.port!,
      extra_args: ["-m", "/x.gguf"],
    });

    const boot = await ensureModelServing(model);

    expect(boot).toEqual({ owned: false, proc: null });
    expect(existsSync(marker)).toBe(false);
  });
});
