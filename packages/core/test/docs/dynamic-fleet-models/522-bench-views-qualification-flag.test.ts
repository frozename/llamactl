// Part of #522: bench show/history/compare qualification flag
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { benchCompare } from "../../../src/bench/compare.js";
import { BUILTIN_CATALOG } from "../../../src/catalog.js";
import { resolveEnv } from "../../../src/env.js";
import {
  qualificationOverridesFileFor,
  writeQualificationOverride,
} from "../../../src/qualification/overrides.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(
  sectionBody(/^### Reading the qualification flag in bench show, history and compare/) ?? "",
);
const BENCH = readOrEmpty(join(REPO, "packages/cli/src/commands/bench.ts"));
const COMPARE = readOrEmpty(join(REPO, "packages/core/src/bench/compare.ts"));
const QUAL_OVERRIDES_ENV = "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE";

describe("#522 bench views qualification flag", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let env: NodeJS.ProcessEnv;
  let savedQualificationOverridesFile: string | undefined;

  beforeEach(() => {
    temp = makeTempRuntime();
    env = envForTemp(temp);
    env["HOME"] = temp.devStorage;
    savedQualificationOverridesFile = process.env[QUAL_OVERRIDES_ENV];
    Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
  });

  afterEach(() => {
    if (savedQualificationOverridesFile === undefined) {
      Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
    } else {
      process.env[QUAL_OVERRIDES_ENV] = savedQualificationOverridesFile;
    }
    temp.cleanup();
  });

  test("bench show prints a final qualification line", () => {
    for (const needle of [
      "`llamactl bench show <target>`",
      "`catalogQualificationStages`",
      "`packages/core/src/workloadRuntime.ts`",
      "final `qualification=<stage>` line",
      "after `launch_args=`",
      "`legacy` fallback",
    ]) {
      expect(S, needle).toContain(needle);
    }

    const body = enclosingBody(BENCH, "async function runShow(");
    expect(body).toContain("catalogQualificationStages(resolved)");
    expect(body.split("qualification: stage").length - 1).toBe(2);
    expect(BENCH).toContain("lines.push(`qualification=${qualification}`)");
  });

  test("bench history appends a pipe suffix", () => {
    for (const needle of [
      "`llamactl bench history [target]`",
      "` | qualification=<stage>`",
      "current and legacy rows",
      "`collectHistoryLines`",
    ]) {
      expect(S, needle).toContain(needle);
    }

    const body = enclosingBody(BENCH, "function collectHistoryLines(");
    expect(body).toContain("` | qualification=${stage}`");
    expect(body.split("${suffixFor(r.rel)}").length - 1).toBe(2);
  });

  test("bench compare appends the suffix without reordering", () => {
    for (const needle of [
      "`llamactl bench compare [class] [scope]`",
      "` qualification=<stage>`",
      "`missing_benchmarks:`",
      "`qualificationSuffix`",
      "order is unchanged",
    ]) {
      expect(S, needle).toContain(needle);
    }

    for (const signature of [
      "function printTunedCompareRow(",
      "function printMissingBenchmarks(",
    ]) {
      expect(enclosingBody(BENCH, signature)).toContain("${qualificationSuffix(row)}");
    }
    expect(BENCH).toContain("function qualificationSuffix(");
  });

  test("only experimental and degraded are printed; benchCompare carries every stage", () => {
    for (const needle of [
      "`qualificationFlag`",
      "any other stage",
      "`benchCompare`",
      "`qualificationStage`",
    ]) {
      expect(S, needle).toContain(needle);
    }

    expect(BENCH).toContain('stage === "experimental" || stage === "degraded"');
    expect(COMPARE).toContain("catalogQualificationStages(resolved)");
    expect(COMPARE).toContain("qualificationStage: stage");

    const rel = BUILTIN_CATALOG[0]!.rel;
    const file = qualificationOverridesFileFor(resolveEnv(env));
    writeQualificationOverride(file, {
      rel,
      action: "pin",
      stage: "validated",
      author: "test",
      reason: "doc",
    });
    expect(benchCompare({}, env).find((row) => row.rel === rel)?.qualificationStage).toBe(
      "validated",
    );

    writeQualificationOverride(file, {
      rel,
      action: "applied",
      stage: "degraded",
      author: "test",
      reason: "doc",
    });
    writeQualificationOverride(file, {
      rel,
      action: "pin",
      stage: "experimental",
      author: "test",
      reason: "doc",
    });
    expect(benchCompare({}, env).find((row) => row.rel === rel)?.qualificationStage).toBe(
      "experimental",
    );
  });

  test("the stage is current and the flag is a signal only", () => {
    for (const needle of ["not the stage at record time", "signal only", "exit code"]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("the three views read only the local node", () => {
    for (const needle of ["`bench preset`", "`bench vision`", "`--node`"]) {
      expect(S, needle).toContain(needle);
    }

    for (const signature of [
      "async function runShow(",
      "async function runHistory(",
      "async function runCompare(",
    ]) {
      const body = enclosingBody(BENCH, signature);
      expect(body).not.toContain("isLocalDispatch");
      expect(body).not.toContain("getNodeClient");
    }
    for (const signature of ["async function runPreset(", "async function runVision("]) {
      expect(enclosingBody(BENCH, signature)).toContain("isLocalDispatch()");
    }
  });

  test("every cited path exists", () => {
    for (const path of [
      "packages/cli/src/commands/bench.ts",
      "packages/core/src/bench/compare.ts",
      "packages/core/src/workloadRuntime.ts",
    ]) {
      const needle = `\`${path}\``;
      expect(S, needle).toContain(needle);
      expect(readOrEmpty(join(REPO, path)).length).toBeGreaterThan(0);
    }
  });
});
