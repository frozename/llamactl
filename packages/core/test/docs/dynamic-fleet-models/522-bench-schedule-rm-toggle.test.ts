// Part of #522: bench schedule rm and toggle
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_SRC = "packages/cli/src/commands/bench-schedule.ts";
const STORE_SRC = "packages/remote/src/bench/schedule.ts";
const ROUTER_SRC = "packages/remote/src/router.ts";
const LOOP_SRC = "packages/remote/src/bench/scheduleLoop.ts";
const CLI_TEST = "packages/cli/test/bench-schedule.test.ts";
const LOOP_TEST = "packages/remote/test/bench/schedule-loop.test.ts";

const cli = readOrEmpty(join(REPO, CLI_SRC));
const store = readOrEmpty(join(REPO, STORE_SRC));
const router = readOrEmpty(join(REPO, ROUTER_SRC));
const loop = readOrEmpty(join(REPO, LOOP_SRC));
const S = sectionBody(/^### Removing and pausing a suite schedule/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

describe("#522 bench schedule rm and toggle", () => {
  test("rm usage, output and refusals", () => {
    const R = enclosingBody(cli, "async function runRm(");
    for (const needle of [
      "const id = args[0];",
      "bench schedule rm: id is required",
      'refuseUnknownId("bench schedule rm", id)',
      "benchScheduleRemove({ id })",
      "removed ${id}",
    ]) {
      expect(R, needle).toContain(needle);
    }
    const listAt = R.indexOf("benchScheduleList()");
    const removeAt = R.indexOf("benchScheduleRemove(");
    expect(listAt).toBeGreaterThanOrEqual(0);
    expect(removeAt).toBeGreaterThanOrEqual(0);
    expect(listAt).toBeLessThan(removeAt);
    expect(enclosingBody(cli, "function refuseUnknownId(")).toContain(
      "${prefix}: no bench schedule with id '${id}'",
    );

    const sec = section();
    for (const needle of [
      "`llamactl bench schedule rm <id>`",
      "`removed <id>`",
      "`bench schedule rm: id is required`",
      "`bench schedule rm: no bench schedule with id '<id>'`",
      "exits 1",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("toggle checks state before id", () => {
    const T = enclosingBody(cli, "async function runToggle(");
    for (const needle of [
      "const [id, state] = args;",
      "bench schedule toggle: state must be on|off",
      "bench schedule toggle: id is required",
      'refuseUnknownId("bench schedule toggle", id)',
      '${id} ${state === "on" ? "enabled" : "disabled"}',
    ]) {
      expect(T, needle).toContain(needle);
    }
    const stateAt = T.indexOf("bench schedule toggle: state must be on|off");
    const idAt = T.indexOf("bench schedule toggle: id is required");
    const callerAt = T.indexOf("resolveCaller()");
    expect(stateAt).toBeGreaterThanOrEqual(0);
    expect(idAt).toBeGreaterThanOrEqual(0);
    expect(callerAt).toBeGreaterThanOrEqual(0);
    expect(stateAt).toBeLessThan(idAt);
    expect(idAt).toBeLessThan(callerAt);

    const sec = section();
    for (const needle of [
      "`llamactl bench schedule toggle <id> on|off`",
      "`<id> enabled`",
      "`<id> disabled`",
      "`bench schedule toggle: state must be on|off`",
      "`bench schedule toggle: id is required`",
      "`bench schedule toggle: no bench schedule with id '<id>'`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("extra arguments and help", () => {
    expect(enclosingBody(cli, "async function runRm(")).toContain("const id = args[0];");
    expect(enclosingBody(cli, "async function runToggle(")).toContain("const [id, state] = args;");

    const sec = section();
    for (const needle of [
      "ignored",
      "`llamactl bench schedule rm --help`",
      "`no bench schedule with id '--help'`",
      "`llamactl bench schedule --help`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("global flag refusals", () => {
    const G = enclosingBody(cli, "function refuseUnsupportedGlobals(");
    for (const needle of [
      "--node is only accepted by ",
      "bench schedule add",
      "bench schedule ${sub}: ",
      "--context is not supported",
      "--cluster-config is not supported",
    ]) {
      expect(G, needle).toContain(needle);
    }
    const nodeAt = G.indexOf("--node is only accepted by ");
    const addAt = G.lastIndexOf("bench schedule add");
    expect(nodeAt).toBeGreaterThanOrEqual(0);
    expect(addAt).toBeGreaterThanOrEqual(0);
    expect(nodeAt).toBeLessThan(addAt);

    const sec = section();
    for (const needle of [
      "bench schedule rm: --node is only accepted by `bench schedule add`",
      "bench schedule toggle: --node is only accepted by `bench schedule add`",
      "`--context`",
      "`--cluster-config`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("store effects", () => {
    expect(enclosingBody(store, "export function removeSchedule(")).toContain(
      "schedules.filter((s) => s.id !== id)",
    );
    expect(enclosingBody(store, "export function updateSchedule(")).toContain(
      "{ ...s, ...patch, id: s.id }",
    );
    expect(enclosingBody(store, "export function addSchedule(")).toContain("already exists");
    const pathBody = enclosingBody(store, "export function defaultScheduleFilePath(");
    for (const needle of ["LLAMACTL_BENCH_SCHEDULES", "bench-schedules.yaml"]) {
      expect(pathBody, needle).toContain(needle);
    }
    const toggleAt = router.indexOf("benchScheduleToggle: t.procedure");
    const statusAt = router.indexOf("benchSchedulerStatus");
    expect(toggleAt).toBeGreaterThanOrEqual(0);
    expect(statusAt).toBeGreaterThan(toggleAt);
    expect(router.slice(toggleAt, statusAt)).toContain("enabled: input.enabled,");

    const sec = section();
    for (const needle of [
      "`bench-schedules.yaml`",
      "`LLAMACTL_BENCH_SCHEDULES`",
      "`lastRunAt`",
      "`lastError`",
      "`perf.sqlite`",
      "`<id>-<ISO timestamp>`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("disabled and removed schedules never fire or get stamped", () => {
    expect(enclosingBody(store, "export function isDue(")).toContain(
      "if (!schedule.enabled) return false;",
    );
    expect(enclosingBody(store, "export function recordRunOutcome(")).toContain(
      "if (!current?.enabled) return false;",
    );
    expect(loop).toContain("if (fresh === undefined || !isDue(fresh, now)) continue;");

    const sec = section();
    for (const needle of [
      "`isDue`",
      "`recordRunOutcome`",
      "in flight",
      "`bench schedule kick`",
      "next tick",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  test("cites existing paths and placement", () => {
    const paths = [CLI_SRC, STORE_SRC, ROUTER_SRC, LOOP_SRC, CLI_TEST, LOOP_TEST];
    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    const sec = section();
    for (const path of paths) {
      expect(sec, path).toContain(`\`${path}\``);
    }

    const lines = doc.split("\n");
    const headingAt = lines.findIndex((line) =>
      line.startsWith("### Removing and pausing a suite schedule"),
    );
    const addRefusalsAt = lines.findIndex((line) =>
      line.startsWith("### Argument refusals for bench schedule add"),
    );
    const listingAt = lines.findIndex((line) => line.startsWith("### Listing suite schedules"));
    const comparingAt = lines.findIndex((line) =>
      line.startsWith("### Comparing perf runs for an arm"),
    );
    expect(headingAt).toBeGreaterThanOrEqual(0);
    expect(addRefusalsAt).toBeGreaterThanOrEqual(0);
    expect(listingAt).toBeGreaterThanOrEqual(0);
    expect(comparingAt).toBeGreaterThanOrEqual(0);
    expect(headingAt).toBeGreaterThan(addRefusalsAt);
    expect(headingAt).toBeLessThan(comparingAt);
    expect(
      lines.slice(listingAt + 1, comparingAt).filter((line) => line.startsWith("## ")),
    ).toEqual([]);
  });
});
