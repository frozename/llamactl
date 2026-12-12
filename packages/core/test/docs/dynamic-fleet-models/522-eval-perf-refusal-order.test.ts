// Part of #522: eval perf refusal order
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const SRC_PATH = "packages/cli/src/commands/eval-perf.ts";
const COVERAGE_PATH = "packages/cli/test/eval-perf-strict-flags.test.ts";
const src = readOrEmpty(join(REPO, SRC_PATH));
const sec = flat(sectionBody(/^### Flag refusals for eval perf/) ?? "");

describe("#522 eval perf refusal order", () => {
  test("documents that parsing and value checks both refuse before the engine and the store", () => {
    expect(sec).not.toBe("");
    for (const needle of [
      "`runEvalPerf` parses the argv first (`parsePerfArgv`)",
      "then checks the parsed values (`resolveRunInput`, which owns the `--pid must be a positive integer` refusal)",
      "before it builds the engine client, reads `/v1/models` or opens the perf store",
      "before the engine is contacted",
      "before a perf store is opened",
    ]) {
      expect(sec, needle).toContain(needle);
    }
    expect(sec).not.toContain(
      "The argv is parsed first in `runEvalPerf`, so every refusal here happens",
    );
  });

  test("both refusal returns precede the engine client, launch, /v1/models read and store open", () => {
    const body = enclosingBody(src, "export async function runEvalPerf(");
    expect(body).not.toBe("");

    const PARSE_RETURN = 'if ("error" in parsed) return fail(parsed.error);';
    const RESOLVE_RETURN = 'if ("error" in resolved) return fail(resolved.error);';
    const parseReturnAt = body.indexOf(PARSE_RETURN);
    const resolveReturnAt = body.indexOf(RESOLVE_RETURN);
    expect(parseReturnAt, "parse refusal return").toBeGreaterThanOrEqual(0);
    expect(body.indexOf(PARSE_RETURN, parseReturnAt + 1), "duplicate parse refusal return").toBe(
      -1,
    );
    expect(resolveReturnAt, "resolve refusal return").toBeGreaterThanOrEqual(0);
    expect(
      body.indexOf(RESOLVE_RETURN, resolveReturnAt + 1),
      "duplicate resolve refusal return",
    ).toBe(-1);

    const parseCallAt = body.indexOf("parsePerfArgv(argv)");
    expect(parseCallAt, "parsePerfArgv call").toBeGreaterThanOrEqual(0);
    expect(parseCallAt, "parsePerfArgv before parse refusal").toBeLessThan(parseReturnAt);
    const resolveCallAt = body.indexOf("resolveRunInput(values, parsed.launch)");
    expect(resolveCallAt, "resolveRunInput call").toBeGreaterThanOrEqual(0);
    expect(resolveCallAt, "resolveRunInput after parse refusal").toBeGreaterThan(parseReturnAt);
    expect(resolveCallAt, "resolveRunInput before resolve refusal").toBeLessThan(resolveReturnAt);

    const gates = [
      ["engine client", body.indexOf("createHttpPerfEngineClient(")],
      ["launch", body.indexOf("prepareRequestedLaunch(")],
      ["/v1/models read", body.search(/\b(?:readServedModels|client\.listModels)\(/)],
      ["store open", body.indexOf("new Database(")],
    ] as const;
    for (const [gateLabel, gateAt] of gates) {
      expect(gateAt, `${gateLabel} gate`).toBeGreaterThanOrEqual(0);
    }

    const refusals = [
      ["parse refusal", parseReturnAt],
      ["resolve refusal", resolveReturnAt],
    ] as const;
    for (const [refusalLabel, refusalAt] of refusals) {
      for (const [gateLabel, gateAt] of gates) {
        expect(refusalAt, `${refusalLabel} before ${gateLabel}`).toBeLessThan(gateAt);
      }
    }
  });

  test("the --pid positive-integer refusal comes from resolveRunInput", () => {
    expect(enclosingBody(src, "function resolveRunInput(")).toContain("readPositiveInts(");
    expect(enclosingBody(src, "function readPositiveInts(")).toContain(
      'parsePositiveInt(values["--pid"], "--pid")',
    );
    expect(enclosingBody(src, "function parsePositiveInt(")).toContain(
      "must be a positive integer",
    );
    expect(enclosingBody(src, "function parsePerfArgv(")).not.toBe("");
  });

  test("every cited path in the section exists and is pinned", () => {
    const cited = [
      ...new Set(
        [...sec.matchAll(/`(packages\/[\w./-]+\.ts)`/g)].flatMap((match) =>
          match[1] === undefined ? [] : [match[1]],
        ),
      ),
    ].sort();
    expect(cited).toEqual([COVERAGE_PATH, SRC_PATH].sort());

    for (const path of [COVERAGE_PATH, SRC_PATH]) {
      expect(sec, path).toContain(`\`${path}\``);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
