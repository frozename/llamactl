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
import { loadModels } from "../src/matrix/cli.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const REV = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
const INVALID_HF_REVISION_MESSAGE =
  "invalid ModelSpec: hf_revision must be a 40-character lowercase hex commit hash";

const servers: ReturnType<typeof Bun.serve>[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop(true)));
  servers.length = 0;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-eval-declared-hf-rev-"));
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
  hf_revision?: string | null;
  unavailable?: {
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

function validLlamacppEntry(): Record<string, unknown> {
  return {
    name: "m1",
    gguf_path: "/models/m1.gguf",
    quant: "Q4_K_M",
    family: "qwen",
    size_params: "8b",
    host: "127.0.0.1",
    port: 8080,
    extra_args: ["--ctx-size", "4096"],
    managed: false,
  };
}

function writeModels(entries: unknown): string {
  const path = join(tempDir(), "models.json");
  writeFileSync(path, JSON.stringify(entries));
  return path;
}

async function loadModelsRejection(entries: unknown[]): Promise<unknown> {
  const path = writeModels(entries);
  return await loadModels(path).then(
    () => null,
    (err: unknown) => err,
  );
}

async function expectInvalidHfRevision(entry: Record<string, unknown>): Promise<void> {
  const rejection = await loadModelsRejection([entry]);
  expect(rejection).toBeInstanceOf(Error);
  if (rejection instanceof Error) {
    expect(rejection.message).toBe(INVALID_HF_REVISION_MESSAGE);
  }
}

describe("matrix provenance declared hf_revision (#521)", () => {
  // Kills: dropping the ModelSpec hf_revision pass-through into matrixProvenanceInput.
  test("runMatrix records a declared hf_revision for an unmanaged gufo model", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      name: "glm-gufo",
      engine: "gufo",
      managed: false,
      gguf_path: "/models/glm53-flash-a4e3s/abcd1234/Q4_K_M.gguf",
      quant: "Q4_K_M",
      family: "glm",
      size_params: "30b",
      host: "127.0.0.1",
      port,
      extra_args: ["--ctx-size", "8192"],
      hf_revision: REV,
    };
    const prov = await runModelMatrix(model, "run-gufo-declared-hf-rev");
    expect(prov.hf_revision).toBe(REV);
    expect(prov.unavailable?.hf_revision).toBeUndefined();
  });

  // Kills: inverting precedence so a path-derived snapshot revision overrides the declared hf_revision.
  test("runMatrix prefers a declared hf_revision over the revision derived from gguf_path", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      name: "llamacpp-declared-hf-rev",
      managed: false,
      gguf_path: `/hf/models--org--repo/snapshots/${OTHER}/m.gguf`,
      quant: "Q4_K_M",
      family: "qwen",
      size_params: "8b",
      host: "127.0.0.1",
      port,
      extra_args: ["--ctx-size", "8192"],
      hf_revision: REV,
    };
    const prov = await runModelMatrix(model, "run-llamacpp-declared-hf-rev");
    expect(prov.hf_revision).toBe(REV);
    expect(prov.unavailable?.hf_revision).toBeUndefined();
  });

  // Kills: skipping hf_revision validation in loadModels for symbolic revisions.
  test("loadModels rejects a symbolic hf_revision", async () => {
    await expectInvalidHfRevision({ ...validLlamacppEntry(), hf_revision: "main" });
  });

  // Kills: loosening the hf_revision validation to accept uppercase, short, blank, or non-string (number, array, object) values.
  test.each([
    { label: "uppercase", value: REV.toUpperCase() },
    { label: "8-char revision", value: REV.slice(0, 8) },
    { label: "empty string", value: "" },
    { label: "non-string number", value: 123 },
    { label: "single-element array", value: [REV] },
    { label: "object", value: { rev: REV } },
  ])("loadModels rejects an invalid hf_revision ($label)", async ({ value }) => {
    await expectInvalidHfRevision({ ...validLlamacppEntry(), hf_revision: value });
  });

  // Kills: dropping hf_revision during loadModels validation or normalization.
  test("loadModels accepts a 40-hex hf_revision and round-trips it", async () => {
    const entry = { ...validLlamacppEntry(), hf_revision: REV };
    const loaded: unknown = await loadModels(writeModels([entry]));
    expect(loaded).toEqual([entry]);
  });

  // Kills: treating an absent hf_revision declaration as a placeholder instead of null plus an unavailable reason.
  test("runMatrix records null hf_revision with the no-snapshots reason when undeclared", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      name: "glm-gufo",
      engine: "gufo",
      managed: false,
      gguf_path: "/models/glm53-flash-a4e3s/abcd1234/Q4_K_M.gguf",
      quant: "Q4_K_M",
      family: "glm",
      size_params: "30b",
      host: "127.0.0.1",
      port,
      extra_args: ["--ctx-size", "8192"],
    };
    const prov = await runModelMatrix(model, "run-gufo-undeclared-hf-rev");
    expect(prov.hf_revision).toBeNull();
    expect(prov.unavailable?.hf_revision).toBe(
      "gguf path is not under an HF snapshots/<rev>/ directory",
    );
  });

  // Kills: dropping path-derived HF revision fallback when no hf_revision is declared.
  test("runMatrix still derives hf_revision from an HF snapshots path when undeclared", async () => {
    const port = startStubServer();
    const model: ModelSpec = {
      name: "llamacpp-path-derived-hf-rev",
      managed: false,
      gguf_path: `/hf/models--org--repo/snapshots/${OTHER}/m.gguf`,
      quant: "Q4_K_M",
      family: "qwen",
      size_params: "8b",
      host: "127.0.0.1",
      port,
      extra_args: ["--ctx-size", "8192"],
    };
    const prov = await runModelMatrix(model, "run-llamacpp-path-derived-hf-rev");
    expect(prov.hf_revision).toBe(OTHER);
    expect(prov.unavailable?.hf_revision).toBeUndefined();
  });
});
