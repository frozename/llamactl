// #521: lastCtxSize and matrix provenance ctx take only a positive safe integer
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
import { lastCtxSize } from "../src/matrix/runner.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const NO_POSITIVE_CTX_SUFFIX = "flags declare no positive --ctx-size/-c";
const FAKE_COMPLETION = '{"label":"yes","memory_related":true,"reason":"x"}';

const servers: ReturnType<typeof Bun.serve>[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop(true)));
  servers.length = 0;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-ctx-safe-integer-"));
  dirs.push(dir);
  return dir;
}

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
  unavailable?: {
    ctx?: string;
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

function unsafeCtxModel(name: string, port: number): ModelSpec {
  return {
    name,
    engine: "gufo",
    managed: false,
    gguf_path: "/models/m.gguf",
    quant: "Q4_K_M",
    family: "qwen",
    size_params: "8b",
    host: "127.0.0.1",
    port,
    extra_args: ["-c", "99999999999999999999"],
  };
}

function noPositiveCtxReason(name: string): string {
  return `ModelSpec ${name} ${NO_POSITIVE_CTX_SUFFIX}`;
}

describe("lastCtxSize safe integers (#521)", () => {
  test("R1: a separate -c value above MAX_SAFE_INTEGER is unavailable", () => {
    expect(lastCtxSize(["-c", "9007199254740993"])).toBeNull();
  });

  test("R2: an inline --ctx-size value above MAX_SAFE_INTEGER is unavailable", () => {
    expect(lastCtxSize(["--ctx-size=99999999999999999999"])).toBeNull();
  });

  test("R3: a separate --ctx-size value at 2^53 is unavailable", () => {
    expect(lastCtxSize(["--ctx-size", "9007199254740992"])).toBeNull();
  });

  test("R4: an unsafe last -c value ends the scan instead of falling through", () => {
    expect(lastCtxSize(["-c", "4096", "-c", "9007199254740992"])).toBeNull();
  });

  test("G1: MAX_SAFE_INTEGER remains available", () => {
    expect(lastCtxSize(["-c", "9007199254740991"])).toBe(9007199254740991);
  });

  test("G2: an ordinary positive ctx remains available", () => {
    expect(lastCtxSize(["-c", "4096"])).toBe(4096);
  });
});

describe("matrix provenance safe-integer ctx (#521)", () => {
  test("R5: an unsafe gufo ctx records null with the no-positive-flags reason", async () => {
    const port = startStubServer();
    const model = unsafeCtxModel("gufo-unsafe-ctx", port);
    const provenance = await runModelMatrix(model, "run-r5-gufo-unsafe-ctx");
    expect(provenance.ctx).toBeNull();
    expect(provenance.unavailable?.ctx).toBe(noPositiveCtxReason("gufo-unsafe-ctx"));
  });
});
