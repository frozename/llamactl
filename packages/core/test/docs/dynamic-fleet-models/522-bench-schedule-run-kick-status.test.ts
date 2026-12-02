// Part of #522: bench schedule run, kick, status and the run lock
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_SRC = "packages/cli/src/commands/bench-schedule.ts";
const LOOP_SRC = "packages/remote/src/bench/scheduleLoop.ts";
const STORE_SRC = "packages/remote/src/bench/schedule.ts";
const CLI_TEST = "packages/cli/test/bench-schedule.test.ts";
const LOOP_TEST = "packages/remote/test/bench/schedule-loop.test.ts";

const cli = readOrEmpty(join(REPO, CLI_SRC));
const loop = readOrEmpty(join(REPO, LOOP_SRC));
const store = readOrEmpty(join(REPO, STORE_SRC));
const S = sectionBody(/^### Running the schedule loop and kicking a tick$/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

describe("#522 bench schedule run, kick, status and the run lock", () => {
  test("placement", () => {
    const sec = section();
    expect(sec).toBeDefined();

    const lines = doc.split("\n");
    const headingAt = lines.findIndex((line) =>
      line.startsWith("### Running the schedule loop and kicking a tick"),
    );
    const removingAt = lines.findIndex((line) =>
      line.startsWith("### Removing and pausing a suite schedule"),
    );
    const listingAt = lines.findIndex((line) => line.startsWith("### Listing suite schedules"));
    const comparingAt = lines.findIndex((line) =>
      line.startsWith("### Comparing perf runs for an arm"),
    );
    expect(headingAt).toBeGreaterThanOrEqual(0);
    expect(removingAt).toBeGreaterThanOrEqual(0);
    expect(listingAt).toBeGreaterThanOrEqual(0);
    expect(comparingAt).toBeGreaterThanOrEqual(0);
    expect(headingAt).toBeGreaterThan(removingAt);
    expect(headingAt).toBeLessThan(comparingAt);
    expect(
      lines.slice(listingAt + 1, comparingAt).filter((line) => line.startsWith("## ")),
    ).toEqual([]);
  });

  test("cited paths", () => {
    const sec = section();
    const paths = [CLI_SRC, LOOP_SRC, STORE_SRC, CLI_TEST, LOOP_TEST];
    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(sec, path).toContain(`\`${path}\``);
    }

    const cited = [...new Set(sec.match(/\bpackages\/[A-Za-z0-9_./-]+\.ts\b/g) ?? [])].sort();
    expect(cited).toEqual([...paths].sort());
  });

  test("run arguments, output, stop drain and first tick", () => {
    const sec = section();

    const parseRun = enclosingBody(cli, "function parseRunArgs(");
    for (const needle of [
      "let tickIntervalSeconds = 60;",
      'if (flagName(arg) !== "--interval")',
      "Unknown flag: ${arg}",
    ]) {
      expect(parseRun, needle).toContain(needle);
    }
    expect(enclosingBody(cli, "function intervalError(")).toContain(
      "--interval must be an integer between 30 and 3600",
    );
    const parseInterval = enclosingBody(cli, "function parseIntervalSeconds(");
    expect(parseInterval).toContain("/^\\d+$/");
    expect(parseInterval).toContain("value >= 30 && value <= 3600");

    const runLoopBody = enclosingBody(cli, "async function runLoop(");
    for (const needle of [
      "bench schedule run: ${describeCallerError(err)}",
      "bench-scheduler: running (tick every ${String(parsed.tickIntervalSeconds)}s); Ctrl-C to stop",
      "bench-scheduler: stopped",
    ]) {
      expect(runLoopBody, needle).toContain(needle);
    }
    expect(enclosingBody(cli, "async function drainInflight(")).toContain(
      "bench-scheduler: stop requested, waiting for in-flight bench to finish",
    );

    const startBody = enclosingBody(loop, "export function startBenchScheduler(");
    expect(startBody).toContain("acquireRunLock();");
    expect(startBody).toContain("void tick(opts.getClient, { forLoop: true }, opts.runSuite);");
    expect(enclosingBody(loop, "async function tick(")).toContain(
      "if (opts.forLoop && !state.running) break;",
    );

    for (const needle of [
      "`llamactl bench schedule run [--interval=<seconds>]`",
      "`--interval 120`",
      "`--interval=120`",
      "`--interval must be an integer between 30 and 3600`",
      "`Unknown flag: <arg>`",
      "`bench-scheduler: running (tick every <n>s); Ctrl-C to stop`",
      "`bench-scheduler: stop requested, waiting for in-flight bench to finish`",
      "`bench-scheduler: stopped`",
      "`bench schedule run: <message>`",
      "the first tick fires at once",
      "15 minutes",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("start and stop are loop-control refusals", () => {
    const sec = section();

    expect(cli).toContain("the bench scheduler loop lives in the process that runs it: use ");
    expect(cli).toContain("(foreground; stop it with Ctrl-C or ");
    const dispatch = enclosingBody(cli, "export async function runBenchSchedule(");
    const startAt = dispatch.indexOf('case "start":');
    const stopAt = dispatch.indexOf('case "stop":');
    const refusalAt = dispatch.indexOf("${LOOP_CONTROL_REFUSAL}\\n");
    expect(startAt).toBeGreaterThanOrEqual(0);
    expect(stopAt).toBeGreaterThan(startAt);
    expect(refusalAt).toBeGreaterThan(stopAt);

    for (const needle of [
      "`llamactl bench schedule start` and `llamactl bench schedule stop` are not daemon controls",
      "print the refusal and exit 1",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("run lock lifecycle and stale holder reclamation", () => {
    const sec = section();

    expect(enclosingBody(store, "export function benchRunLockPath(")).toContain(
      "bench-schedule-run.lock",
    );
    const heldMessage = enclosingBody(loop, "function lockHeldMessage(");
    expect(heldMessage).toContain("a bench scheduler run already holds the run lock ");
    expect(heldMessage).toContain("stop it before kicking or starting another run");
    const acquire = enclosingBody(loop, "function acquireRunLock(");
    expect(acquire).toContain("stayed contended; try again");
    expect(acquire).toContain("RUN_LOCK_RECLAIM_ATTEMPTS");
    expect(enclosingBody(loop, "function runLockIsStale(")).toContain(
      "holder.pid === process.pid || !pidAlive(holder.pid)",
    );
    expect(enclosingBody(loop, "function readRunLock(")).toContain('"unknown"');
    expect(enclosingBody(loop, "export function startBenchScheduler(")).toContain(
      "acquireRunLock();",
    );
    expect(enclosingBody(loop, "export async function kickBenchScheduler(")).toContain(
      "acquireRunLock();",
    );

    for (const needle of [
      "`bench-schedule-run.lock`",
      "`bench-schedules.yaml`",
      "`a bench scheduler run already holds the run lock (pid <pid>, started <startedAt>); stop it before kicking or starting another run`",
      "`bench scheduler run lock at <path> stayed contended; try again`",
      "dead",
      "`acquireRunLock`",
      "`benchRunLockPath`",
      "whichever `run` or `kick` last took it",
      "`ps -p <pid>`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("kick output, outcome stamping and suite runner errors", () => {
    const sec = section();

    const dispatch = enclosingBody(cli, "export async function runBenchSchedule(");
    expect(dispatch).toContain('case "kick":');
    expect(dispatch).toContain("return await runKick();");
    expect(dispatch).not.toContain("runKick(rest");

    const kick = enclosingBody(cli, "async function runKick(");
    for (const needle of [
      "bench schedule kick: ${describeCallerError(err)}",
      "no schedules due",
      "return failed ? 1 : 0;",
    ]) {
      expect(kick, needle).toContain(needle);
    }
    expect(enclosingBody(cli, "function formatRecentEntry(")).toContain(
      '${entry.ts} ${entry.id} ${entry.node} ${entry.ok ? "ok" : "FAIL"}',
    );
    expect(loop).toContain("bench run timed out after 15m");
    expect(loop).toContain("patch: { lastRunAt, lastError: msg }");
    expect(enclosingBody(store, "export function recordRunOutcome(")).toContain(
      "saveSchedules(updateSchedule(fresh, id, patch), path);",
    );
    expect(cli).toContain("benchSuiteRunner: createPerfBenchSuiteRunner(seams.perfSuite),");
    expect(enclosingBody(cli, "export function createPerfBenchSuiteRunner(")).toContain(
      "unknown engine '${engine}' for schedule '${req.scheduleId}'",
    );

    for (const needle of [
      "`bench schedule kick --help`",
      "`no schedules due`",
      "`<ts> <id> <node> ok`",
      "`<ts> <id> <node> FAIL <message>`",
      "`bench schedule kick: <message>`",
      "`bench run timed out after 15m`",
      "`unknown engine '<engine>' for schedule '<id>'`",
      "`lastRunAt`",
      "`lastError`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
    expect(sec).not.toContain("no suite runner configured");
  });

  test("status loop line and json shape", () => {
    const sec = section();

    const formatLoop = enclosingBody(cli, "function formatLoopLine(");
    expect(formatLoop).toContain(
      "loop: not running in this process (start it with `llamactl bench schedule run`)",
    );
    expect(formatLoop).toContain('inflight: ${loop.inflight ? "yes" : "no"})');
    const status = enclosingBody(cli, "async function runStatus(");
    expect(status).toContain("JSON.stringify({ loop, schedules }, null, 2)");
    expect(status).not.toContain("No bench schedules");
    expect(enclosingBody(loop, "export function benchSchedulerStatus(")).toContain(
      "running: state.running,",
    );

    for (const needle of [
      "``loop: not running in this process (start it with `llamactl bench schedule run`)``",
      "`loop: running (tick every <n>s, last tick <time|->, next tick <time|->, inflight: yes|no)`",
      "in-process",
      "even while",
      "`--json`",
      "`{ loop, schedules }`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });
});
