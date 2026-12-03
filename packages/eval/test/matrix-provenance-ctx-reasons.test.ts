// #521: matrix provenance context-size and omlx HF-revision reasons.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildJsonClassifierWorkload,
  type ModelSpec,
  type ProvenanceReaders,
  runMatrix,
} from "../src/index.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const REV = "0123456789abcdef0123456789abcdef01234567";
const NO_POSITIVE_CTX_SUFFIX = "flags declare no positive --ctx-size/-c";
const ENGINE_CTX_SUFFIX =
  "context size is not read from ModelSpec flags; eval parses --ctx-size/-c only for llamacpp and gufo";
const OMLX_HF_REVISION_REASON =
  "engine omlx serves an MLX model directory, not a GGUF file; declare hf_revision on the ModelSpec to record it";

const servers: ReturnType<typeof Bun.serve>[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop(true)));
  servers.length = 0;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-ctx-reasons-"));
  dirs.push(dir);
  return dir;
}

const FAKE_COMPLETION = '{"label":"yes","memory_related":true,"reason":"x"}';

function startStubServer(): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req): Response {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/health") {
        return new Response("ok");
      }
      if (req.method === "POST" && path === "/v1/chat/completions") {
        return Response.json({
          choices: [{ message: { content: FAKE_COMPLETION } }],
          usage: { completion_tokens: 3 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return server.port!;
}

function chatCorpusRow(): string {
  return JSON.stringify({
    messages: [
      { role: "user", content: "q" },
      { role: "assistant", content: JSON.stringify({ label: "yes" }) },
    ],
  });
}

function classifierWorkload(corpusPath: string): ReturnType<typeof buildJsonClassifierWorkload> {
  return buildJsonClassifierWorkload({
    name: "probe",
    corpus_path: corpusPath,
    labelField: "label",
    validLabels: new Set(["yes", "no"]),
  });
}

function fakeReaders(): ProvenanceReaders {
  return {
    sha256File: (path: string): string =>
      path.endsWith(".gguf") ? "a".repeat(64) : "b".repeat(64),
    engineVersion: (): { version: string; commit: string } => ({
      version: "9.9.9",
      commit: "abcdef1",
    }),
    hostname: (): string => "fake-host",
  };
}

interface ParsedProvenance {
  ctx?: number | null;
  hf_revision?: string | null;
  unavailable?: {
    ctx?: string;
    gguf_sha256?: string;
    hf_revision?: string;
  };
}

async function runModelMatrix(model: ModelSpec, runId: string): Promise<ParsedProvenance> {
  const dir = tempDir();
  const corpusPath = join(dir, "corpus.jsonl");
  writeFileSync(corpusPath, `${chatCorpusRow()}\n`);
  const db = new Database(":memory:");
  await runMatrix({
    models: [model],
    workloads: [classifierWorkload(corpusPath)],
    db,
    runId,
    provenanceReaders: fakeReaders(),
  });
  const row = db.query("SELECT provenance_json FROM matrix_provenance").get() as
    | { provenance_json: string }
    | undefined;
  expect(row).toBeDefined();
  return JSON.parse(row!.provenance_json) as ParsedProvenance;
}

function baseModel(name: string, port: number): ModelSpec {
  return {
    name,
    engine: "llamacpp",
    managed: false,
    gguf_path: "/models/m.gguf",
    quant: "Q4_K_M",
    family: "qwen",
    size_params: "8b",
    host: "127.0.0.1",
    port,
    extra_args: ["--ctx-size", "4096"],
  };
}

function noPositiveCtxReason(name: string): string {
  return `ModelSpec ${name} ${NO_POSITIVE_CTX_SUFFIX}`;
}

function engineCtxReason(engine: string): string {
  return `engine ${engine} ${ENGINE_CTX_SUFFIX}`;
}

describe("matrix provenance ctx reasons (#521)", () => {
  // Kills: reporting a non-positive llamacpp ctx flag as merely absent.
  test("R1: llamacpp -c 0 records null ctx with the no-positive-flags reason", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      ...baseModel("llamacpp-zero-ctx", port),
      extra_args: ["-c", "0"],
    };
    const prov = await runModelMatrix(model, "run-r1-llamacpp-zero-ctx");
    expect(prov.ctx).toBeNull();
    expect(prov.unavailable?.ctx).toBe(noPositiveCtxReason("llamacpp-zero-ctx"));
  });

  // Kills: reporting a non-positive inline gufo ctx flag as merely absent.
  test("R2: gufo --ctx-size=0 records null ctx with the no-positive-flags reason", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      ...baseModel("gufo-zero-inline-ctx", port),
      engine: "gufo",
      extra_args: ["--ctx-size=0"],
    };
    const prov = await runModelMatrix(model, "run-r2-gufo-zero-inline-ctx");
    expect(prov.ctx).toBeNull();
    expect(prov.unavailable?.ctx).toBe(noPositiveCtxReason("gufo-zero-inline-ctx"));
  });

  // Kills: a ctx-absent message that is false when no ctx flag was declared at all.
  test("R3: gufo without a ctx flag records the same no-positive-flags reason", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      ...baseModel("gufo-no-ctx-flag", port),
      engine: "gufo",
      extra_args: [],
    };
    const prov = await runModelMatrix(model, "run-r3-gufo-no-ctx-flag");
    expect(prov.ctx).toBeNull();
    expect(prov.unavailable?.ctx).toBe(noPositiveCtxReason("gufo-no-ctx-flag"));
  });

  // Kills: implying kapitsa ctx was undeclared when eval never parses kapitsa flags.
  test("R4: kapitsa records the engine-not-parsed ctx reason even with --ctx-size", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      ...baseModel("kapitsa-ctx-not-parsed", port),
      engine: "kapitsa",
      extra_args: ["--ctx-size", "8192"],
    };
    const prov = await runModelMatrix(model, "run-r4-kapitsa-ctx-not-parsed");
    expect(prov.ctx).toBeNull();
    expect(prov.unavailable?.ctx).toBe(engineCtxReason("kapitsa"));
  });

  // Kills: implying omlx ctx was undeclared when eval never parses omlx flags.
  test("R5: omlx records the engine-not-parsed ctx reason even with --ctx-size", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      ...baseModel("omlx-ctx-not-parsed", port),
      engine: "omlx",
      gguf_path: "/models/x.gguf",
      mlx_model_dir: "/models/mlx/x",
      extra_args: ["--ctx-size", "8192"],
    };
    const prov = await runModelMatrix(model, "run-r5-omlx-ctx-not-parsed");
    expect(prov.ctx).toBeNull();
    expect(prov.unavailable?.ctx).toBe(engineCtxReason("omlx"));
  });

  // Kills: attributing a missing omlx HF revision to a GGUF path the engine does not use.
  test("R6: omlx without hf_revision records the declare-it-on-ModelSpec reason", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      ...baseModel("omlx-no-hf-revision", port),
      engine: "omlx",
      gguf_path: "/models/x.gguf",
      mlx_model_dir: "/models/mlx/x",
      extra_args: ["--ctx-size", "8192"],
    };
    const prov = await runModelMatrix(model, "run-r6-omlx-no-hf-revision");
    expect(prov.hf_revision).toBeNull();
    expect(prov.unavailable?.hf_revision).toBe(OMLX_HF_REVISION_REASON);
  });

  test("G1: llamacpp with a positive --ctx-size keeps ctx available", async () => {
    const port = startStubServer();
    const model = baseModel("llamacpp-positive-ctx", port);
    const prov = await runModelMatrix(model, "run-g1-llamacpp-positive-ctx");
    expect(prov.ctx).toBe(4096);
    expect(prov.unavailable?.ctx).toBeUndefined();
  });

  test("G2: omlx with a declared hf_revision keeps it available", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      ...baseModel("omlx-declared-hf-revision", port),
      engine: "omlx",
      gguf_path: "/models/x.gguf",
      mlx_model_dir: "/models/mlx/x",
      hf_revision: REV,
    };
    const prov = await runModelMatrix(model, "run-g2-omlx-declared-hf-revision");
    expect(prov.hf_revision).toBe(REV);
    expect(prov.unavailable?.hf_revision).toBeUndefined();
  });

  test("G3: llamacpp outside HF snapshots keeps the no-snapshots hf_revision reason", async () => {
    const port = startStubServer();
    const model = baseModel("llamacpp-outside-hf-snapshots", port);
    const prov = await runModelMatrix(model, "run-g3-llamacpp-outside-hf-snapshots");
    expect(prov.hf_revision).toBeNull();
    expect(prov.unavailable?.hf_revision).toBe(
      "gguf path is not under an HF snapshots/<rev>/ directory",
    );
  });

  test("G4: omlx keeps the MLX-directory gguf_sha256 reason", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      ...baseModel("omlx-gguf-reason", port),
      engine: "omlx",
      gguf_path: "/models/x.gguf",
      mlx_model_dir: "/models/mlx/x",
    };
    const prov = await runModelMatrix(model, "run-g4-omlx-gguf-reason");
    expect(prov.unavailable?.gguf_sha256).toBe(
      "engine omlx serves an MLX model directory, not a GGUF file",
    );
  });
});
