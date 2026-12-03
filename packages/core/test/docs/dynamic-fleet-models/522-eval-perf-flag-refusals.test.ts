// Part of #522: eval perf flag refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const SRC_PATH = "packages/cli/src/commands/eval-perf.ts";
const COVERAGE_PATH = "packages/cli/test/eval-perf-strict-flags.test.ts";
const src = readOrEmpty(join(REPO, SRC_PATH));
const S = sectionBody(/^### Flag refusals for eval perf/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

describe("#522 eval perf flag refusals", () => {
  test("documents the unknown, bare and boolean-value refusals", () => {
    const sec = section();
    for (const needle of [
      "`--flag value`",
      "`--flag=value`",
      "`eval perf: unknown flag '<arg>'`",
      "`eval perf: unexpected argument '<arg>'`",
      "`eval perf: --launch takes no value`",
      "exits 1",
    ]) {
      expect(sec, needle).toContain(needle);
    }

    const parse = enclosingBody(src, "function parseSingleArg(");
    for (const needle of ["unknown flag '", "unexpected argument '", "--launch takes no value"]) {
      expect(parse, needle).toContain(needle);
    }

    const failure = enclosingBody(src, "function fail(");
    expect(failure).toContain("`eval perf: ${message}\\n`");
    expect(failure).toContain("return 1");
  });

  test("documents repeated flags, including --launch", () => {
    const sec = section();
    for (const needle of [
      "`eval perf: <flag> given more than once`",
      "`eval perf: --launch given more than once`",
    ]) {
      expect(sec, needle).toContain(needle);
    }

    expect(enclosingBody(src, "function parseSingleArg(")).toContain("given more than once");
    expect(enclosingBody(src, "function parsePerfArgv(")).toContain(
      '"--launch given more than once"',
    );
  });

  test("documents that a following -- token is not swallowed as a value", () => {
    const sec = section();
    for (const needle of [
      "`eval perf: missing value for <flag>`",
      "`--quant --launch`",
      "`--flags=--ctx-size 4096`",
      "`--pid -5`",
      "`--pid must be a positive integer`",
    ]) {
      expect(sec, needle).toContain(needle);
    }

    expect(enclosingBody(src, "function takeSeparateValue(")).toContain('next.startsWith("--")');
    expect(enclosingBody(src, "function parsePositiveInt(")).toContain(
      "must be a positive integer",
    );
  });

  test("documents the blank-value flags and the empty --flags list", () => {
    const sec = section();
    const match = /const NON_BLANK_VALUE_FLAGS[^=]*= new Set\(\[([^\]]*)\]\)/.exec(src);
    const members = [...(match?.[1] ?? "").matchAll(/"([^"]+)"/g)]
      .flatMap((m) => (m[1] === undefined ? [] : [m[1]]))
      .sort();
    expect(members).toEqual(["--binary", "--db", "--gguf", "--quant", "--run-id"]);

    const listStart = sec.indexOf("A blank or whitespace-only value for");
    expect(listStart, "missing blank-value list sentence").toBeGreaterThanOrEqual(0);
    const listEnd = sec.indexOf("(`NON_BLANK_VALUE_FLAGS`", listStart);
    expect(listEnd, "missing NON_BLANK_VALUE_FLAGS citation").toBeGreaterThan(listStart);
    const list = sec.slice(listStart, listEnd);
    const documented = [...list.matchAll(/`(--[^`]+)`/g)]
      .flatMap((m) => (m[1] === undefined ? [] : [m[1]]))
      .sort();
    expect(documented).toEqual(members);
    expect(sec).toContain("The other valued flags refuse an empty value with their own message.");
    expect(sec).not.toContain("refuse a blank with their own message");
    expect(sec).toContain("`--flags=`");
    expect(sec).toContain("empty launch-flag list");

    const missing = enclosingBody(src, "function isMissingValue(");
    expect(missing).toContain("NON_BLANK_VALUE_FLAGS.has(name)");
    expect(missing).toContain('value.trim() === ""');
  });

  test("documents that refusals come before the engine or the store is touched", () => {
    const sec = section();
    for (const needle of ["before the engine is contacted", "before a perf store is opened"]) {
      expect(sec, needle).toContain(needle);
    }

    const body = enclosingBody(src, "export async function runEvalPerf(");
    const parseAt = body.indexOf("parsePerfArgv(argv)");
    expect(parseAt).toBeGreaterThanOrEqual(0);
    expect(parseAt).toBeLessThan(body.indexOf("createHttpPerfEngineClient("));
    expect(parseAt).toBeLessThan(body.indexOf("readServedModels(client)"));
    expect(enclosingBody(src, "async function readServedModels(")).toContain("client.listModels()");
  });

  test("every cited path exists and is named", () => {
    const sec = section();
    for (const path of [SRC_PATH, COVERAGE_PATH]) {
      expect(sec, path).toContain(`\`${path}\``);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    const refusalAt = doc.indexOf("### Flag refusals for eval perf");
    const evidenceAt = doc.indexOf("### Capturing evidence for an arm");
    const scheduledAt = doc.indexOf("### Scheduled perf suites for an arm");
    expect(evidenceAt).toBeGreaterThanOrEqual(0);
    expect(scheduledAt).toBeGreaterThan(evidenceAt);
    expect(refusalAt).toBeGreaterThan(evidenceAt);
    expect(refusalAt).toBeLessThan(scheduledAt);
  });
});
