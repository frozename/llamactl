import { describe, expect, test } from "bun:test";

import { unscoredCellReason } from "../src/matrix/cell-unavailable-reason.js";
import { cellUnavailableReason } from "../src/matrix/report.js";

const BOOT =
  "model boot failed: model gufo-arm: engine gufo is not managed by eval and is not reachable at 127.0.0.1:1; run the server externally";

interface ReasonFixture {
  n_rows: number;
  per_class_metrics_json: string;
}

const FIXTURES: ReasonFixture[] = [
  { n_rows: 50, per_class_metrics_json: "{}" },
  { n_rows: 0, per_class_metrics_json: JSON.stringify({ error: BOOT }) },
  { n_rows: 0, per_class_metrics_json: '{"error":"corpus_load_failed"}' },
  { n_rows: 0, per_class_metrics_json: "not json" },
  { n_rows: 0, per_class_metrics_json: '{"error":""}' },
  { n_rows: 0, per_class_metrics_json: '{"error":5}' },
  { n_rows: 0, per_class_metrics_json: "[]" },
  { n_rows: 0, per_class_metrics_json: "null" },
  { n_rows: -1, per_class_metrics_json: "{}" },
];

describe("matrix cell unavailable reason parity", () => {
  test("leaf module exports unscoredCellReason", () => {
    expect(typeof unscoredCellReason).toBe("function");
  });

  test("unscoredCellReason matches cellUnavailableReason across edge fixtures", () => {
    for (const fixture of FIXTURES) {
      expect(unscoredCellReason(fixture)).toEqual(cellUnavailableReason(fixture));
    }
  });

  test("spot-checks scored and corpus failure reasons", () => {
    expect(unscoredCellReason({ n_rows: 50, per_class_metrics_json: "{}" })).toBeNull();
    expect(
      unscoredCellReason({ n_rows: 0, per_class_metrics_json: '{"error":"corpus_load_failed"}' }),
    ).toBe("no rows scored (corpus_load_failed)");
  });
});
