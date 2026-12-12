// Part of #335: pins renderCard (eval model card) fallbacks, best-row choice and verdict thresholds.
import { describe, expect, test } from "bun:test";

import {
  type HardwareMatrixRow,
  renderCard,
  type SubBenchDetail,
} from "../src/report/render-card.js";

const PLACEHOLDER = "(no per-prompt details available — re-run to regenerate)";

const SCORES = {
  throughput_tps: 10,
  tool_call_score: 0.5,
  context_8k_score: 0.5,
  context_16k_score: 0.5,
  json_score: 0.25,
};

const SOURCE = { ggufPath: "/m.gguf", fileSizeBytes: 1536 * 1024 * 1024 };

function row(overrides: Partial<HardwareMatrixRow>): HardwareMatrixRow {
  return {
    model: "m",
    node: "n",
    ub: 512,
    throughput_tps: 30,
    ttft_ms: 100,
    tool_call_score: 0.5,
    context_8k_score: 0.5,
    context_16k_score: 0.5,
    json_score: 0.5,
    composite: 0.5,
    asof: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("renderCard edge cases", () => {
  test("E1 empty matrix renders header tables and no-runs verdict", () => {
    const md = renderCard({
      modelId: "x",
      source: { ggufPath: "/m.gguf", fileSizeBytes: 1536 * 1024 * 1024, hfRepo: null, hfSha: null },
      hwMatrix: [],
      subBenches: [],
    });
    expect(md.split("\n")).toEqual([
      "# Model Eval: x",
      "",
      "## Identity",
      "- GGUF: /m.gguf",
      "- File size: 1.50 GiB",
      "",
      "## Hardware Matrix",
      "| node | ub | throughput_tps | ttft_ms | composite | asof |",
      "| --- | --- | --- | --- | --- | --- |",
      "",
      "## Sub-Bench Details",
      "## Tuning Sweep",
      "| ub | composite | throughput_tps |",
      "| --- | --- | --- |",
      "",
      "## Verdict",
      "No runs recorded yet.",
    ]);
  });

  test("E2 bare sub-bench uses score fallbacks and placeholders", () => {
    const md = renderCard({
      modelId: "m",
      source: SOURCE,
      hwMatrix: [],
      subBenches: [{ name: "Bare", scores: SCORES }],
    });
    const lines = md.split("\n");
    const start = lines.indexOf("### Bare");
    expect(start).toBeGreaterThan(-1);
    expect(lines.slice(start, start + 11)).toEqual([
      "### Bare",
      "#### Throughput",
      PLACEHOLDER,
      "#### Tool-Calling",
      "- score: 50.0%",
      PLACEHOLDER,
      "#### Context Retrieval",
      PLACEHOLDER,
      "#### JSON Output",
      "- score: 25.0%",
      PLACEHOLDER,
    ]);
    expect(md).not.toContain("- notes:");
  });

  test("E3 explicit sub-bench scores win over bench scores", () => {
    const bench: SubBenchDetail = {
      name: "Explicit",
      scores: SCORES,
      toolCalling: { score: 0.9, failures: [] },
      jsonOutput: { score: 0.125 },
    };
    const md = renderCard({ modelId: "m", source: SOURCE, hwMatrix: [], subBenches: [bench] });
    const lines = md.split("\n");
    expect(lines).toContain("- score: 90.0%");
    expect(lines).toContain("- score: 12.5%");
    expect(md).not.toContain("50.0%");
    expect(md).not.toContain("25.0%");
    // throughput + tool failures + context + json failures all fall back
    expect(lines.filter((line) => line === PLACEHOLDER).length).toBe(4);
  });

  test("E4 throughput spread lists slowest and fastest samples", () => {
    const bench: SubBenchDetail = {
      name: "T",
      scores: SCORES,
      throughput: {
        mean_tps: 5,
        samples: [
          { name: "fast", predicted_per_second: 9 },
          { name: "slow", predicted_per_second: 1 },
          { name: "mid", predicted_per_second: 4 },
        ],
      },
    };
    const md = renderCard({ modelId: "m", source: SOURCE, hwMatrix: [], subBenches: [bench] });
    expect(md).toContain("- mean: 5.00 tps");
    expect(md).toContain("- spread: slowest slow 1.00 tps, fastest fast 9.00 tps");
  });

  test("E4b empty samples print mean only", () => {
    const bench: SubBenchDetail = {
      name: "T",
      scores: SCORES,
      throughput: { mean_tps: 5, samples: [] },
    };
    const md = renderCard({ modelId: "m", source: SOURCE, hwMatrix: [], subBenches: [bench] });
    expect(md).toContain("- mean: 5.00 tps");
    const spreadLines = md.split("\n").filter((line) => line.startsWith("- spread:"));
    expect(spreadLines).toEqual([]);
  });

  test("E5 context retrieval rounds to thirds and reports missing depths as zero", () => {
    const bench: SubBenchDetail = {
      name: "C",
      scores: SCORES,
      contextRetrieval: {
        scores: [
          { depth: 16384, score: 2 / 3 },
          { depth: 8192, score: 1 },
        ],
      },
    };
    const md = renderCard({ modelId: "m", source: SOURCE, hwMatrix: [], subBenches: [bench] });
    const lines = md.split("\n");
    const start = lines.indexOf("#### Context Retrieval");
    expect(start).toBeGreaterThan(-1);
    expect(lines.slice(start + 1, start + 4)).toEqual([
      "- 4k: 0/3 found",
      "- 8k: 3/3 found",
      "- 16k: 2/3 found",
    ]);
  });

  test("E6 best row picks max composite and preserves caller order", () => {
    const matrix = [
      row({ node: "a", ub: 256, composite: 0.41, throughput_tps: 12.345 }),
      row({ node: "b", composite: 0.72 }),
      row({ node: "c", composite: 0.65 }),
    ];
    const md = renderCard({ modelId: "m", source: SOURCE, hwMatrix: matrix, subBenches: [] });
    const lines = md.split("\n");
    expect(lines).toContain("| a | 256 | 12.35 | 100 | 0.410 | 2026-01-01T00:00:00.000Z |");
    expect(lines).toContain("| 256 | 0.410 | 12.35 |");
    expect(lines).toContain("| 512 | 0.720 | 30.00 |");
    expect(lines).toContain("| 512 | 0.650 | 30.00 |");
    const last = lines.at(-1) ?? "";
    expect(
      last.startsWith("Best result is b ub 512 with composite 0.720. Solid agentic candidate"),
    ).toBe(true);
    expect(matrix.map((entry) => entry.node)).toEqual(["a", "b", "c"]);
  });

  test("E6b ties keep the first row as best", () => {
    const md = renderCard({
      modelId: "m",
      source: SOURCE,
      hwMatrix: [row({ node: "x", composite: 0.8 }), row({ node: "y", composite: 0.8 })],
      subBenches: [],
    });
    const last = md.split("\n").at(-1) ?? "";
    expect(last.startsWith("Best result is x ub 512")).toBe(true);
  });

  test("E7a composite >= 0.7 is a solid agentic candidate with strengths only", () => {
    const md = renderCard({
      modelId: "m",
      source: SOURCE,
      hwMatrix: [
        row({
          composite: 0.7,
          throughput_tps: 18,
          tool_call_score: 0.6,
          context_8k_score: 0.3,
          json_score: 0.29,
        }),
      ],
      subBenches: [],
    });
    expect(md.split("\n").at(-1)).toBe(
      "Best result is n ub 512 with composite 0.700. Solid agentic candidate — strong across throughput, tool-calling.",
    );
  });

  test("E7b thresholds are >= not > (0.4 exactly is Mixed)", () => {
    const md = renderCard({
      modelId: "m",
      source: SOURCE,
      hwMatrix: [
        row({
          composite: 0.4,
          throughput_tps: 17.99,
          tool_call_score: 0.59,
          context_8k_score: 0.3,
          json_score: 0.299,
        }),
      ],
      subBenches: [],
    });
    expect(md.split("\n").at(-1)).toBe(
      "Best result is n ub 512 with composite 0.400. Mixed — strong at none, weak at JSON output. Use selectively.",
    );
  });

  test("E7c just below 0.4 composite is not recommended", () => {
    const md = renderCard({
      modelId: "m",
      source: SOURCE,
      hwMatrix: [row({ composite: 0.3999 })],
      subBenches: [],
    });
    expect(md.split("\n").at(-1)).toBe(
      "Best result is n ub 512 with composite 0.400. Not recommended for agentic roles — weak at none.",
    );
  });

  test("E8 notes print only when non-empty", () => {
    const withNotes = renderCard({
      modelId: "m",
      source: SOURCE,
      hwMatrix: [],
      subBenches: [{ name: "N", scores: SCORES, notes: "hello" }],
    });
    const lines = withNotes.split("\n");
    const notesIndex = lines.indexOf("- notes: hello");
    expect(notesIndex).toBeGreaterThan(-1);
    expect(lines[notesIndex - 1]).toBe(PLACEHOLDER);
    const emptyNotes = renderCard({
      modelId: "m",
      source: SOURCE,
      hwMatrix: [],
      subBenches: [{ name: "N", scores: SCORES, notes: "" }],
    });
    expect(emptyNotes).not.toContain("- notes:");
  });
});
