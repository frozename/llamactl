import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cellUnavailableReason,
  listCellRows,
  memoryEfficacyBinaryWorkload,
  type ModelSpec,
  runMatrix,
  type WorkloadEval,
} from "../src/index.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const CORPUS_ROW = JSON.stringify({
  messages: [
    { role: "user", content: "Is this memory related?" },
    { role: "assistant", content: JSON.stringify({ memory_related: true, reason: "x" }) },
  ],
});

function makeModel(): ModelSpec {
  return {
    name: "unmanaged-model",
    gguf_path: "/models/unmanaged-model.gguf",
    quant: "Q4",
    family: "test",
    size_params: "1b",
    host: "127.0.0.1",
    port: 8080,
    extra_args: [],
  };
}

describe("runMatrix empty corpus", () => {
  test("empty corpus writes an unscored corpus-has-no-rows cell without inference", async () => {
    const db = new Database(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "llamactl-matrix-empty-corpus-"));
    const corpusPath = join(dir, "corpus.jsonl");
    const origFetch = globalThis.fetch;
    let chatCalls = 0;
    globalThis.fetch = ((url: Request | string | URL) => {
      const urlStr = url instanceof Request ? url.url : url.toString();
      if (urlStr.includes(":8080/health")) {
        return Promise.resolve(new Response("ok", { status: 200 }));
      }
      if (urlStr.includes(":8080/v1/chat/completions")) {
        chatCalls += 1;
      }
      return Promise.reject(new Error(`unexpected fetch ${urlStr}`));
    }) as unknown as typeof fetch;

    try {
      writeFileSync(corpusPath, "");
      const workload: WorkloadEval = {
        ...memoryEfficacyBinaryWorkload,
        corpus_path: corpusPath,
      };
      const run = await runMatrix({ models: [makeModel()], workloads: [workload], db });
      const rows = listCellRows(db, { run_id: run.runId });

      expect(rows).toHaveLength(1);
      const cell = rows[0]!;
      expect(cell.n_rows).toBe(0);
      expect(cell.errors).toBe(0);
      expect(cell.primary_metric_value).toBe(0);
      expect(chatCalls).toBe(0);
      const perClass = JSON.parse(cell.per_class_metrics_json) as Record<string, unknown>;
      expect(perClass["error"]).toBe("corpus has no rows");
      expect(cellUnavailableReason(cell)).toBe("no rows scored (corpus has no rows)");
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  test("every malformed corpus line writes an unscored parse-error cell without inference", async () => {
    const db = new Database(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "llamactl-matrix-empty-corpus-"));
    const corpusPath = join(dir, "corpus.jsonl");
    const origFetch = globalThis.fetch;
    let chatCalls = 0;
    globalThis.fetch = ((url: Request | string | URL) => {
      const urlStr = url instanceof Request ? url.url : url.toString();
      if (urlStr.includes(":8080/health")) {
        return Promise.resolve(new Response("ok", { status: 200 }));
      }
      if (urlStr.includes(":8080/v1/chat/completions")) {
        chatCalls += 1;
      }
      return Promise.reject(new Error(`unexpected fetch ${urlStr}`));
    }) as unknown as typeof fetch;

    try {
      writeFileSync(corpusPath, "not json\n{oops\n");
      const workload: WorkloadEval = {
        ...memoryEfficacyBinaryWorkload,
        corpus_path: corpusPath,
      };
      const run = await runMatrix({ models: [makeModel()], workloads: [workload], db });
      const rows = listCellRows(db, { run_id: run.runId });

      expect(rows).toHaveLength(1);
      const cell = rows[0]!;
      expect(cell.n_rows).toBe(0);
      expect(cell.errors).toBe(2);
      expect(chatCalls).toBe(0);
      const perClass = JSON.parse(cell.per_class_metrics_json) as Record<string, unknown>;
      expect(perClass["error"]).toBe("every corpus line failed to parse as JSON (2)");
      expect(cellUnavailableReason(cell)).toBe(
        "no rows scored (every corpus line failed to parse as JSON (2))",
      );
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  test("one valid row keeps the cell scored when another corpus line is malformed", async () => {
    const db = new Database(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "llamactl-matrix-empty-corpus-"));
    const corpusPath = join(dir, "corpus.jsonl");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((url: Request | string | URL) => {
      const urlStr = url instanceof Request ? url.url : url.toString();
      if (urlStr.includes(":8080/health")) {
        return Promise.resolve(new Response("ok", { status: 200 }));
      }
      if (urlStr.includes(":8080/v1/chat/completions")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '{"memory_related":true}' } }],
              usage: { completion_tokens: 5 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`unexpected fetch ${urlStr}`));
    }) as unknown as typeof fetch;

    try {
      writeFileSync(corpusPath, `${CORPUS_ROW}\nnot json\n`);
      const workload: WorkloadEval = {
        ...memoryEfficacyBinaryWorkload,
        corpus_path: corpusPath,
      };
      const run = await runMatrix({ models: [makeModel()], workloads: [workload], db });
      const rows = listCellRows(db, { run_id: run.runId });

      expect(rows).toHaveLength(1);
      const cell = rows[0]!;
      expect(cell.n_rows).toBe(1);
      expect(cell.errors).toBe(1);
      expect(cellUnavailableReason(cell)).toBeNull();
      const perClass = JSON.parse(cell.per_class_metrics_json) as Record<string, unknown>;
      expect(perClass["error"]).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });
});
