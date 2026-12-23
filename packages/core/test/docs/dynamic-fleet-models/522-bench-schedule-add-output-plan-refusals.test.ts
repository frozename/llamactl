// Part of #522: bench schedule add output and plan refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_SRC = "packages/cli/src/commands/bench-schedule.ts";
const ROUTER_SRC = "packages/remote/src/router.ts";
const STORE_SRC = "packages/remote/src/bench/schedule.ts";
const SUITES_SRC = "packages/eval/src/perf/suites.ts";
const LOOP_SRC = "packages/remote/src/bench/scheduleLoop.ts";
const CLI_TEST = "packages/cli/test/bench-schedule.test.ts";

const cli = readOrEmpty(join(REPO, CLI_SRC));
const router = readOrEmpty(join(REPO, ROUTER_SRC));
const store = readOrEmpty(join(REPO, STORE_SRC));
const suites = readOrEmpty(join(REPO, SUITES_SRC));
const loop = readOrEmpty(join(REPO, LOOP_SRC));
const S = sectionBody(/^### Output and plan refusals of bench schedule add/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

function expectIncreasingOrder(body: string, needles: readonly string[]): void {
  let prev = -1;
  for (const needle of needles) {
    const at = body.indexOf(needle);
    expect(at, needle).toBeGreaterThan(prev);
    prev = at;
  }
}

describe("#522 bench schedule add output and plan refusals", () => {
  test("planner refusal order", () => {
    const P = enclosingBody(cli, "function planAddArgs(");
    expectIncreasingOrder(P, [
      "id is required",
      "--node is required",
      "--rel is required",
      "--every is required",
      "invalid --every: ${args.every}",
      "--mode must be one of auto, text, vision",
      "validateKind(args.kind)",
      "validateSuiteArgs(kind, args.suite, args.engine)",
      "validateSlotsArg(kind, args.slots)",
      "validateProvenanceArgs(kind, args.quant, args.ctx)",
      "validateLaunchArgs(kind, args.flags, args.hfRevision)",
    ]);

    const V = enclosingBody(cli, "function validateSuiteArgs(");
    expectIncreasingOrder(V, [
      "--suite is required when kind is 'suite'",
      "--suite is only valid when kind is 'suite'",
      "unknown perf suite '${suite}' (known: ${PERF_SUITE_IDS.join(\", \")})",
      "--engine is only valid when kind is 'suite'",
    ]);

    const sec = section();
    for (const needle of [
      "bench schedule add: id is required",
      "bench schedule add: --node is required",
      "bench schedule add: --rel is required",
      "bench schedule add: --every is required",
      "bench schedule add: --mode must be one of auto, text, vision",
      "--suite is required when kind is 'suite'",
      "--suite is only valid when kind is 'suite'",
      "unknown perf suite",
      "planAddArgs",
      "first",
      "nothing is saved",
    ]) {
      expect(sec, needle).toContain(needle);
    }
    expectIncreasingOrder(sec, [
      "bench schedule add: id is required",
      "bench schedule add: --node is required",
      "bench schedule add: --rel is required",
      "bench schedule add: --every is required",
      "bench schedule add: --mode must be",
    ]);
    expectIncreasingOrder(sec, [
      "--suite is only valid when kind is 'suite'`, then the suite id check,",
      "then the suite id check, then the `--engine` checks,",
      "then the `--engine` checks, then the slots,",
    ]);
  });

  test("help and success output", () => {
    const R = enclosingBody(cli, "async function runAdd(");
    for (const needle of [
      "process.stdout.write(USAGE);",
      "added ${planned.input.id}\\n",
      "describeCallerError(err)",
    ]) {
      expect(R, needle).toContain(needle);
    }
    const parseAt = R.indexOf("parseAddArgs(argv)");
    const planAt = R.indexOf("planAddArgs(parsed.args)");
    const addAt = R.indexOf("benchScheduleAdd(planned.input)");
    expect(parseAt).toBeGreaterThanOrEqual(0);
    expect(planAt).toBeGreaterThan(parseAt);
    expect(addAt).toBeGreaterThan(planAt);

    const sec = section();
    for (const needle of [
      "added <id>",
      "-h",
      "--help",
      "llamactl bench schedule add --help",
      "exits 0",
      "stdout",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("control-plane refusals", () => {
    const start = router.indexOf("benchScheduleAdd: t.procedure");
    const end = router.indexOf("benchScheduleRemove: t.procedure");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThanOrEqual(0);
    expect(start).toBeLessThan(end);
    const slice = router.slice(start, end);
    for (const needle of [
      ".min(60)",
      ".max(30 * 24 * 3600)",
      ".regex(/^[a-z0-9][a-z0-9._-]*$/)",
      ".max(64)",
      ".max(256)",
      "enabled: true,",
      'mode: input.mode ?? "auto",',
      "benchScheduleMod.addSchedule(existing",
    ]) {
      expect(slice, needle).toContain(needle);
    }
    expect(enclosingBody(store, "export function addSchedule(")).toContain(
      "schedule with id '${entry.id}' already exists",
    );
    expect(enclosingBody(cli, "function describeCallerError(")).toContain('messages.join("; ")');
    expect(enclosingBody(cli, "function resolveCaller(")).toContain("remoteRouter.createCaller(");

    const sec = section();
    for (const needle of [
      "bench schedule add: schedule with id '<id>' already exists",
      "describeCallerError",
      "; ",
      "^[a-z0-9][a-z0-9._-]*$",
      "64",
      "256",
      "enabled: true",
      "auto",
      "bench-schedules.yaml",
      "LLAMACTL_BENCH_SCHEDULES",
      "in-process",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("suite id is checked at add and again at fire time", () => {
    const V = enclosingBody(cli, "function validateSuiteArgs(");
    expect(V).toContain("(PERF_SUITE_IDS as readonly string[]).includes(suite)");
    expect(V).not.toContain("resolvePerfSuite");

    const C = enclosingBody(cli, "export function createPerfBenchSuiteRunner(");
    const engineAt = C.indexOf("unknown engine '${engine}' for schedule");
    const resolveAt = C.indexOf("ev.resolvePerfSuite(req.suite)");
    const endpointAt = C.indexOf("suiteEndpoint(req.node");
    expect(engineAt).toBeGreaterThanOrEqual(0);
    expect(resolveAt).toBeGreaterThan(engineAt);
    expect(endpointAt).toBeGreaterThan(resolveAt);

    expect(enclosingBody(suites, "export function resolvePerfSuite(")).toContain(
      "unknown perf suite '${id}' (known: ${PERF_SUITE_IDS.join(\", \")})",
    );
    expect(enclosingBody(loop, "async function runWithOutcome(")).toContain(
      "patch: { lastRunAt, lastError: msg }",
    );

    const sec = section();
    for (const needle of [
      "bench schedule add: unknown perf suite 'perf-bogus' (known: perf-quick, perf-full)",
      "unknown perf suite '<suite>' (known: perf-quick, perf-full)",
      "PERF_SUITE_IDS",
      "validateSuiteArgs",
      "lastError",
      "resolvePerfSuite",
      "benchScheduleAdd",
      "bench-schedules.yaml",
      "perf-quick",
      "perf-full",
      "add again with a valid suite.",
    ]) {
      expect(sec, needle).toContain(needle);
    }
    expect(sec).not.toContain("Neither the CLI nor the router checks");
    expect(sec).not.toContain("add again with a valid preset");
  });

  test("cites existing paths and placement", () => {
    const paths = [CLI_SRC, ROUTER_SRC, STORE_SRC, SUITES_SRC, LOOP_SRC, CLI_TEST];
    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    const sec = section();
    for (const path of paths) {
      expect(sec, path).toContain(`\`${path}\``);
    }
    const cited = [
      ...new Set([...sec.matchAll(/\bpackages\/[A-Za-z0-9_./-]+\.ts\b/g)].map((m) => m[0])),
    ].sort();
    expect(cited).toEqual([...paths].sort());

    const lines = doc.split("\n");
    const headingAt = lines.findIndex((line) =>
      line.startsWith("### Output and plan refusals of bench schedule add"),
    );
    const addRefusalsAt = lines.findIndex((line) =>
      line.startsWith("### Argument refusals for bench schedule add"),
    );
    const rmAt = lines.findIndex((line) =>
      line.startsWith("### Removing and pausing a suite schedule"),
    );
    expect(headingAt).toBeGreaterThanOrEqual(0);
    expect(addRefusalsAt).toBeGreaterThanOrEqual(0);
    expect(rmAt).toBeGreaterThanOrEqual(0);
    expect(headingAt).toBeGreaterThan(addRefusalsAt);
    expect(headingAt).toBeLessThan(rmAt);

    const listingAt = lines.findIndex((line) => line.startsWith("### Listing suite schedules"));
    const comparingAt = lines.findIndex((line) =>
      line.startsWith("### Comparing perf runs for an arm"),
    );
    expect(listingAt).toBeGreaterThanOrEqual(0);
    expect(comparingAt).toBeGreaterThanOrEqual(0);
    expect(
      lines.slice(listingAt + 1, comparingAt).filter((line) => line.startsWith("## ")),
    ).toEqual([]);
  });
});
