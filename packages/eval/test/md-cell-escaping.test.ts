// #521 RED: eval Markdown tables must keep backslash-pipe values and multi-line reasons inside one cell.
import { describe, expect, test } from "bun:test";

import type { CellRow, EvalProvenance } from "../src/index.js";
import type { MatrixProvenanceRow } from "../src/matrix/store.js";

import { type Cell, renderMd } from "../src/matrix/diff.js";
import { renderMarkdownReport } from "../src/matrix/report.js";
import { type PerfDiffMeta, renderPerfDiffJson, renderPerfDiffMd } from "../src/perf/diff.js";

const P: EvalProvenance = {
  engine: "gufo",
  engine_version: null,
  engine_commit: "abc1234",
  binary_sha256: null,
  gguf_sha256: "a".repeat(64),
  hf_revision: null,
  quant: "IQ2_XXS",
  ctx: 8192,
  flags: ["--ctx-size", "8192", "-ngl", "99"],
  host: "host-a",
  unavailable: {
    engine_version: "engine --version exited with code 3: boom",
    binary_sha256: "ModelSpec m1 declares no engine binary (engine gufo runs outside eval)",
  },
};

function makeCell(
  row: Partial<CellRow> & Pick<CellRow, "model_name" | "workload_name" | "finished_at">,
): CellRow {
  return {
    run_id: "run-1",
    runner_version: 1,
    model_spec_json: "{}",
    n_rows: 5,
    primary_metric_name: "accuracy",
    primary_metric_value: 0.5,
    per_class_metrics_json: "{}",
    latency_p50_ms: 100,
    latency_p95_ms: 200,
    throughput_tps: 10,
    errors: 0,
    started_at: "2026-05-17T00:00:00.000Z",
    host_machine: "host-a",
    ...row,
  };
}

function provenanceRow(
  modelName: string,
  provenance: EvalProvenance = P,
  runId = "run-1",
): MatrixProvenanceRow {
  return { run_id: runId, model_name: modelName, provenance };
}

type PerfProvenanceEntry = PerfDiffMeta["provenance"][number];

function provenanceDiff(
  field: PerfProvenanceEntry["field"],
  baseline: PerfProvenanceEntry["baseline"],
  candidate: PerfProvenanceEntry["candidate"],
  verdict: PerfProvenanceEntry["verdict"],
): PerfProvenanceEntry {
  return { field, baseline, candidate, verdict, reason: null };
}

function perfMeta(provenance: PerfDiffMeta["provenance"]): PerfDiffMeta {
  return {
    base: "base",
    cand: "cand",
    baseModel: "m1",
    baseEngine: "gufo",
    candModel: "m1",
    candEngine: "gufo",
    provenance,
  };
}

function renderProvenanceReport(provenance: EvalProvenance): string {
  return renderMarkdownReport(
    [makeCell({ model_name: "m1", workload_name: "wl", finished_at: "2026-05-17T00:01:00.000Z" })],
    { runId: "run-1", provenance: [provenanceRow("m1", provenance)] },
  );
}

function unescapedPipeCount(line: string): number {
  let count = 0;
  let backslashes = 0;
  for (const char of line) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === "|" && backslashes % 2 === 0) count += 1;
    backslashes = 0;
  }
  return count;
}

function lineStarting(md: string, prefix: string): string {
  const line = md.split("\n").find((candidate) => candidate.startsWith(prefix));
  expect(line).toBeDefined();
  if (line === undefined) throw new Error("unreachable");
  return line;
}

describe("#521 markdown cell escaping", () => {
  test("R1 perf diff keeps a backslash-pipe flags token inside one cell", () => {
    const md = renderPerfDiffMd(
      [],
      perfMeta([
        provenanceDiff("flags", ["--reverse-prompt=a\\|b"], ["--reverse-prompt=a\\|b"], "same"),
      ]),
    );
    const row = lineStarting(md, "| flags |");

    expect(unescapedPipeCount(row)).toBe(5);
    expect(row).toContain("a\\\\\\|b");
  });

  test("R2 perf diff folds a newline in a string provenance value into its cell", () => {
    const md = renderPerfDiffMd(
      [],
      perfMeta([provenanceDiff("host", "h1\nrack 2", "h2", "differs")]),
    );

    expect(md).toContain("| host | h1 rack 2 | h2 | differs |");
    const hostLines = md.split("\n").filter((line) => line.startsWith("| host"));
    expect(hostLines.length).toBeGreaterThan(0);
    for (const line of hostLines) {
      expect(line.endsWith("|")).toBe(true);
    }
  });

  test("R3 matrix report folds a multi-line provenance unavailable reason", () => {
    const reason =
      "engine --version exited with code 1: dyld[42]: Library not loaded: @rpath/libggml.dylib\n" +
      "  Referenced from: /opt/llama-server";
    const provenance: EvalProvenance = {
      ...P,
      unavailable: { ...(P.unavailable ?? {}), engine_version: reason },
    };
    const md = renderProvenanceReport(provenance);

    expect(md.split("\n")).toContain(
      "| run-1 | m1 | engine_version | unavailable (engine --version exited with code 1: dyld[42]: Library not loaded: @rpath/libggml.dylib Referenced from: /opt/llama-server) |",
    );
  });

  test("R4 matrix report keeps a backslash-pipe provenance flags token inside one cell", () => {
    const md = renderProvenanceReport({ ...P, flags: ["--reverse-prompt=a\\|b"] });
    const row = lineStarting(md, "| run-1 | m1 | flags |");

    expect(unescapedPipeCount(row)).toBe(5);
    expect(row).toContain("a\\\\\\|b");
  });

  test("R5 matrix report folds a multi-line unavailable-cell error into the bullet", () => {
    const md = renderMarkdownReport([
      makeCell({
        model_name: "m1",
        workload_name: "wl",
        n_rows: 0,
        per_class_metrics_json: JSON.stringify({
          error: "judge j boot failed: first\r\nsecond",
        }),
        finished_at: "2026-05-17T00:01:00.000Z",
      }),
    ]);

    expect(md.split("\n")).toContain(
      "- m1 / wl: no rows scored (judge j boot failed: first second)",
    );
    expect(md).not.toContain("first\r");
    expect(md).not.toContain("first\n");
  });

  test("R6 matrix diff folds a newline in a model name into its cell", () => {
    const cell: Cell = {
      run_id: "r",
      model_name: "m\n1",
      workload_name: "wl",
      n_rows: 1,
      primary_metric_name: "accuracy",
      primary_metric_value: 0.5,
      throughput_tps: 1,
      latency_p50_ms: 1,
      errors: 0,
      started_at: "2026-05-17T00:00:00.000Z",
    };
    const md = renderMd([cell]);

    expect(md).toContain("| wl | m 1 | 1 | accuracy |");
  });

  test("R7 perf diff folds a lone carriage return the same way as a newline", () => {
    const md = renderPerfDiffMd([], perfMeta([provenanceDiff("host", "a\rb", "h2", "differs")]));

    expect(md.split("\n").some((line) => line.includes("| host | a b |"))).toBe(true);
  });

  test("G1 a plain pipe is still escaped once", () => {
    const perfMd = renderPerfDiffMd(
      [],
      perfMeta([provenanceDiff("flags", ["--grammar=a|b"], ["--grammar=a|b"], "same")]),
    );
    expect(perfMd).toContain("| flags | --grammar=a\\|b | --grammar=a\\|b | same |");

    const reportMd = renderProvenanceReport({ ...P, host: "h|1" });
    expect(reportMd).toContain("| run-1 | m1 | host | h\\|1 |");
  });

  test("G2 renderPerfDiffJson preserves newline and backslash-pipe bytes", () => {
    const meta = perfMeta([
      provenanceDiff("host", "h1\nrack 2", "h2", "differs"),
      provenanceDiff("flags", ["--reverse-prompt=a\\|b"], ["--reverse-prompt=a\\|b"], "same"),
    ]);
    const parsed = JSON.parse(renderPerfDiffJson([], meta)) as {
      provenance: PerfDiffMeta["provenance"];
    };
    const host = parsed.provenance.find((entry) => entry.field === "host");
    const flags = parsed.provenance.find((entry) => entry.field === "flags");

    expect(host?.baseline).toBe("h1\nrack 2");
    expect(flags?.baseline).toEqual(["--reverse-prompt=a\\|b"]);
    expect(flags?.candidate).toEqual(["--reverse-prompt=a\\|b"]);
  });

  test("G3 matrix diff keeps a backslash-pipe model name escaped without extra columns", () => {
    const cell: Cell = {
      run_id: "r",
      model_name: "a\\|b",
      workload_name: "wl",
      n_rows: 1,
      primary_metric_name: "accuracy",
      primary_metric_value: 0.5,
      throughput_tps: 1,
      latency_p50_ms: 1,
      errors: 0,
      started_at: "2026-05-17T00:00:00.000Z",
    };
    const row = lineStarting(renderMd([cell]), "| wl |");

    expect(unescapedPipeCount(row)).toBe(9);
  });

  test("G4 a value with no special characters renders unchanged", () => {
    const md = renderPerfDiffMd(
      [],
      perfMeta([provenanceDiff("quant", "IQ2_XXS", "IQ2_XXS", "same")]),
    );

    expect(md).toContain("| quant | IQ2_XXS | IQ2_XXS | same |");
  });
});
