// Part of #522: bench schedule add argument refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const SRC_PATH = "packages/cli/src/commands/bench-schedule.ts";
const COVERAGE_PATH = "packages/cli/test/bench-schedule-add-argv.test.ts";
const src = readOrEmpty(join(REPO, SRC_PATH));
const S = sectionBody(/^### Argument refusals for bench schedule add/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

describe("#522 bench schedule add argument refusals", () => {
  test("documents the refusal prefix, exit code and pre-save ordering", () => {
    const body = enclosingBody(src, "async function runAdd(");
    for (const needle of [
      "`bench schedule add: ${parsed.message}\\n`",
      "`bench schedule add: ${planned.error}\\n`",
      "return 1",
    ]) {
      expect(body, needle).toContain(needle);
    }
    const parseAt = body.indexOf("parseAddArgs(argv)");
    const planAt = body.indexOf("planAddArgs(parsed.args)");
    const callerAt = body.indexOf("resolveCaller()");
    expect(parseAt).toBeGreaterThanOrEqual(0);
    expect(planAt).toBeGreaterThanOrEqual(0);
    expect(callerAt).toBeGreaterThanOrEqual(0);
    expect(parseAt).toBeLessThan(callerAt);
    expect(planAt).toBeLessThan(callerAt);

    const sec = section();
    for (const needle of [
      "`--flag value`",
      "`--flag=value`",
      "`bench schedule add: <message>`",
      "exits 1",
      "saves no schedule",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("documents the valued flag set and unknown-flag refusal", () => {
    const match = /const VALUED_ADD_FLAGS[^=]*= new Set\(\[([^\]]*)\]\)/.exec(src);
    const members = [...(match?.[1] ?? "").matchAll(/"([^"]+)"/g)]
      .flatMap((m) => (m[1] === undefined ? [] : [m[1]]))
      .sort();
    expect(members).toEqual([
      "--ctx",
      "--engine",
      "--every",
      "--flags",
      "--hf-revision",
      "--kind",
      "--mode",
      "--quant",
      "--rel",
      "--slots",
      "--suite",
    ]);
    expect(enclosingBody(src, "function flagTokenError(")).toContain("Unknown flag: ${arg}");

    const sec = section();
    const listStart = sec.indexOf("The valued flags are");
    expect(listStart, "missing valued-flag list sentence").toBeGreaterThanOrEqual(0);
    const listEnd = sec.indexOf("(`VALUED_ADD_FLAGS`)", listStart);
    expect(listEnd, "missing VALUED_ADD_FLAGS citation").toBeGreaterThan(listStart);
    const documented = [...sec.slice(listStart, listEnd).matchAll(/`(--[^`]+)`/g)]
      .flatMap((m) => (m[1] === undefined ? [] : [m[1]]))
      .sort();
    expect(documented).toEqual(members);
    for (const needle of ["`--node`", "global flag", "`Unknown flag: <arg>`"]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("documents repeated valued flags", () => {
    const body = enclosingBody(src, "function flagTokenError(");
    expect(body).toContain("given more than once");
    expect(body).toContain("seen.has(name)");

    const sec = section();
    for (const needle of ["`<flag> given more than once`", "`--quant=Q4_K_M --quant=Q8_0`"]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("documents values that would swallow a following flag", () => {
    const body = enclosingBody(src, "function separatedValueError(");
    expect(body).toContain('rest[0]?.startsWith("-")');
    expect(body).toContain("Missing value for ${name}");
    expect(body).toContain("FLAGS_ATTACH_REQUIRED");

    const sec = section();
    for (const needle of [
      "`Missing value for <flag>`",
      "`--rel --kind suite`",
      "`--quant --ctx 4096`",
      "`--ctx -1`",
      "`Missing value for --ctx`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("documents positional arguments rejected after the schedule id", () => {
    const body = enclosingBody(src, "function addPositional(");
    expect(body).toContain("args.positional.length > 0");
    expect(body).toContain("unexpected argument '${arg}'");

    const sec = section();
    for (const needle of [
      "`unexpected argument '<arg>'`",
      "`--flags=--ctx-size 4096 -fa`",
      "`unexpected argument '4096'`",
      '`--flags="--ctx-size 4096 -fa"`',
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("documents the kind validation refusal", () => {
    expect(enclosingBody(src, "function validateKind(")).toContain(
      '"--kind must be one of preset, suite"',
    );
    expect(enclosingBody(src, "function planAddArgs(")).toContain("validateKind(args.kind)");

    const sec = section();
    for (const needle of ["`--kind must be one of preset, suite`", "`--kind=`"]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("cites existing paths and sits in the suite-schedule reference", () => {
    for (const path of [SRC_PATH, COVERAGE_PATH]) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    const lines = doc.split("\n");
    const refusalAt = lines.findIndex((line) =>
      line.startsWith("### Argument refusals for bench schedule add"),
    );
    const listingAt = lines.findIndex((line) => line.startsWith("### Listing suite schedules"));
    const comparingAt = lines.findIndex((line) =>
      line.startsWith("### Comparing perf runs for an arm"),
    );
    const declaredHfAt = lines.findIndex((line) =>
      line.startsWith("### Declared HF revision for a suite schedule"),
    );
    expect(listingAt).toBeGreaterThanOrEqual(0);
    expect(comparingAt).toBeGreaterThanOrEqual(0);
    expect(declaredHfAt).toBeGreaterThanOrEqual(0);
    expect(refusalAt, `heading index ${String(refusalAt)}`).toBeGreaterThan(listingAt);
    expect(refusalAt).toBeLessThan(comparingAt);
    expect(
      lines.slice(declaredHfAt + 1, comparingAt).filter((line) => line.startsWith("## ")),
    ).toEqual([]);

    const sec = section();
    for (const path of [SRC_PATH, COVERAGE_PATH]) {
      expect(sec, path).toContain(`\`${path}\``);
    }
  });
});
