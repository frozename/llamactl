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

describe("runMatrix all rows failed", () => {
  test("every inference row failed writes an unscored error cell with the first error line", async () => {
    const db = new Database(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "llamactl-matrix-all-failed-"));
    const corpusPath = join(dir, "corpus.jsonl");
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((url: Request | string | URL) => {
      const urlStr = url instanceof Request ? url.url : url.toString();
      if (urlStr.includes(":8080/health")) {
        return Promise.resolve(new Response("ok", { status: 200 }));
      }
      if (urlStr.includes(":8080/v1/chat/completions")) {
        return Promise.resolve(new Response("boom\nsecond line", { status: 500 }));
      }
      return Promise.reject(new Error(`unexpected fetch ${urlStr}`));
    }) as unknown as typeof fetch;

    try {
      writeFileSync(corpusPath, `${CORPUS_ROW}\n${CORPUS_ROW}\n`);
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
      const perClass = JSON.parse(cell.per_class_metrics_json) as Record<string, unknown>;
      expect(perClass["error"]).toBe("inference failed on every corpus row (2): HTTP 500: boom");
      expect(cellUnavailableReason(cell)).toBe(
        "no rows scored (inference failed on every corpus row (2): HTTP 500: boom)",
      );
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  test("one scored row keeps the cell scored when another row fails inference", async () => {
    const db = new Database(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "llamactl-matrix-all-failed-"));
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
        if (chatCalls === 1) {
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
        return Promise.resolve(new Response("boom\nsecond line", { status: 500 }));
      }
      return Promise.reject(new Error(`unexpected fetch ${urlStr}`));
    }) as unknown as typeof fetch;

    try {
      writeFileSync(corpusPath, `${CORPUS_ROW}\n${CORPUS_ROW}\n`);
      const workload: WorkloadEval = {
        ...memoryEfficacyBinaryWorkload,
        corpus_path: corpusPath,
      };
      const run = await runMatrix({ models: [makeModel()], workloads: [workload], db });
      const rows = listCellRows(db, { run_id: run.runId });

      expect(rows).toHaveLength(1);
      const cell = rows[0]!;
      expect(cell.n_rows).toBe(2);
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
