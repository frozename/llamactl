// Part of #521: eval perf run-id reuse refusal documentation pins.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const SRC = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf.ts"));
const SEC = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

const DOCUMENTED_SENTENCE =
  "Reusing that id for the same model is refused with `eval perf: run '<id>' already has perf rows for model '<model>' in <db>; pass a new --run-id` before provenance is collected or the suite runs (`existingRunRefusal`, `packages/cli/src/commands/eval-perf.ts`); rows other models hold under the same run id are kept, and the printed table lists only the `--model` rows.";

describe("#521 eval perf run id reuse", () => {
  test("the capture-evidence section documents the reuse refusal and output scope", () => {
    expect(SEC.length).toBeGreaterThan(0);
    expect(SEC).toContain(DOCUMENTED_SENTENCE);
    for (const needle of [
      "eval perf: run '<id>' already has perf rows for model '<model>' in <db>; pass a new --run-id",
      "before provenance is collected or the suite runs",
      "rows other models hold under the same run id are kept",
      "the printed table lists only the `--model` rows",
      "(`existingRunRefusal`, `packages/cli/src/commands/eval-perf.ts`)",
    ]) {
      expect(SEC, needle).toContain(needle);
    }
  });

  test("existingRunRefusal carries the refusal text", () => {
    const body = enclosingBody(SRC, "function existingRunRefusal(");
    expect(body).toContain("already has perf rows for model");
  });

  test("runEvalPerf refuses reuse before provenance and before opening the store", () => {
    const body = enclosingBody(SRC, "export async function runEvalPerf(");
    const refusalIdx = body.indexOf("existingRunRefusal(");
    const provenanceIdx = body.indexOf("buildProvenance(");
    const databaseIdx = body.indexOf("new Database(dbPath)");
    expect(refusalIdx).toBeGreaterThanOrEqual(0);
    expect(provenanceIdx).toBeGreaterThanOrEqual(0);
    expect(databaseIdx).toBeGreaterThanOrEqual(0);
    expect(refusalIdx).toBeLessThan(provenanceIdx);
    expect(refusalIdx).toBeLessThan(databaseIdx);
  });

  test("runEvalPerf prints only the resolved model's rows for the run", () => {
    const body = enclosingBody(SRC, "export async function runEvalPerf(");
    expect(body).toContain(
      "printPerfTable(listPerfRuns(db, { run_id: runId, model_name: resolved.model }))",
    );
  });
});
