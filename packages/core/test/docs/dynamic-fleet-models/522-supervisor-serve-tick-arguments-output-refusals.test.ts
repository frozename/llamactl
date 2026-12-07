// Part of #522: supervisor serve and tick arguments, output and refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const SUPERVISOR_PATH = "packages/cli/src/commands/supervisor.ts";
const LOOP_PATH = "packages/fleet-supervisor/src/loop.ts";
const STORE_PATH = "packages/remote/src/workload/store.ts";

const supervisorSrc = readOrEmpty(join(REPO, SUPERVISOR_PATH));
const loopSrc = readOrEmpty(join(REPO, LOOP_PATH));
const storeSrc = readOrEmpty(join(REPO, STORE_PATH));

const section = flat(
  sectionBody(/^### Arguments, output and refusals of supervisor serve and tick$/) ?? "",
);

const FRAGMENTS = [
  "Part of #522.",
  "`llamactl supervisor serve [flags]`",
  "`llamactl supervisor tick [flags]`",
  "`--once`",
  "`serve --once`",
  "continuous serve loop",
  "`supervisor: --<flag> must be finite non-negative (got <value>)`",
  "exit 2",
  "`--interval=`",
  "`--clear-ticks=`",
  "`supervisor: clear-ticks must be finite non-negative`",
  "`--severity-threshold=<1|2|3>`",
  "`--kind=ModelHost|ModelRun`",
  "`--workload=<name@url>`",
  "truncated without a message",
  "`supervisor: warning — both --no-workloads and --workload= were passed; --no-workloads wins, workloads ignored.`",
  "`[supervisor] workload=<name> routing via proxy <url> (was <endpoint>)`",
  "`[supervisor] workload=<name> failed to read deployed spec (<message>); using configured URL <endpoint>`",
  "`useProxy: true`",
  "parses the deployed manifest as a `ModelRun`",
  "keeps its configured URL",
  "`supervisor: node=<node> interval=<ms>ms once=<true|false> workloads=<workloads>`",
  "`(mem-only)`",
  "`supervisor: journal=<path>`",
  "`supervisor: engine-throughput=on (read-only /metrics + /slots per ModelHost; direct endpoints only)`",
  "`supervisor: executor=on auto=<true|false> threshold=<n>`",
  "` executeId=<id>`",
  "`supervisor: executor: <status> proposal=<id> action=<type>`",
  "`supervisor: source-staleness reload ARMED at <rev>`",
  "`supervisor: source-staleness reload OFF`",
  "`supervisor: source revision changed since startup (was <rev>, now <rev>)`",
  "` — reloading`",
  "`--no-reload-on-source-change`",
  "`fleet-source-stale`",
  "`fleet-tick-error`",
  "`supervisor: failed to write tick error journal entry: <message>`",
  "`--quiet`",
  "no per-tick",
  "SIGINT",
  "SIGTERM",
];

const ABSENT_FRAGMENTS = [
  "`--limit=`",
  "`--audit-path=`",
  "`--tool=`",
  "`--outcome=`",
  "`--since=`",
  "No entries found in journal",
  "In serve mode",
  "serve only",
];

const CITED_PATHS = [
  "packages/cli/src/commands/supervisor.ts",
  "packages/cli/test/supervisor-numeric-flags.test.ts",
  "packages/cli/test/supervisor-use-proxy.test.ts",
  "packages/fleet-supervisor/src/loop.ts",
  "packages/fleet-supervisor/test/loop.test.ts",
];

describe("#522 supervisor serve and tick arguments, output and refusals", () => {
  test("S1 section is placed among the supervisor journal sections", () => {
    expect(section.length, "section present").toBeGreaterThan(0);
    const headingIndex = doc.indexOf(
      "### Arguments, output and refusals of supervisor serve and tick",
    );
    expect(headingIndex).toBeGreaterThan(
      doc.indexOf("### Reading swap observations in the supervisor journal"),
    );
    expect(headingIndex).toBeGreaterThan(
      doc.indexOf("Coverage: `packages/fleet-supervisor/test/swap-telemetry.test.ts`."),
    );
    expect(headingIndex).toBeLessThan(doc.indexOf("### Supervisor swap observations"));
    expect(headingIndex).toBeLessThan(doc.indexOf("### Running the eval matrix for an arm"));
  });

  test("S2 section pins flags, output lines and refusals", () => {
    expect(section.length, "section present").toBeGreaterThan(0);
    for (const needle of FRAGMENTS) {
      expect(section, needle).toContain(needle);
    }
    expect(section).not.toMatch(/\.ts:\d/);
    for (const absent of ABSENT_FRAGMENTS) {
      expect(section, absent).not.toContain(absent);
    }
  });

  test("S3 source anchors back the documented behavior", () => {
    expect(section.length, "section present").toBeGreaterThan(0);
    for (const needle of [
      'const once = sub === "tick" || flags.once;',
      "const startupRev = once ? undefined : sourceRevision.getSourceRevision();",
      "must be finite non-negative (got ",
      'throw new Error("supervisor: clear-ticks must be finite non-negative");',
      "supervisor: warning — both --no-workloads and --workload= were passed; --no-workloads wins, workloads ignored.",
      "routing via proxy ",
      "failed to read deployed spec (",
      "(mem-only)",
      "supervisor: journal=",
      "supervisor: engine-throughput=on (read-only /metrics + /slots per ModelHost; direct endpoints only)",
      "supervisor: executor=on auto=",
      " executeId=",
      "supervisor: executor: ",
      "source-staleness reload ARMED at ",
      "source-staleness reload OFF",
      "if (v === 1 || v === 2 || v === 3) executor.severityThreshold = v;",
      'if (v === "ModelHost" || v === "ModelRun") state.kind = v;',
      'const [name, endpoint] = v.split("@", 2);',
      "if (name && endpoint) state.workloads.push(",
      "const executorEnabled = flags.auto || flags.executeId !== undefined;",
    ]) {
      expect(supervisorSrc, needle).toContain(needle);
    }

    const loopBody = enclosingBody(supervisorSrc, "async function runSupervisorLoop(");
    for (const needle of ["if (!once) {", 'process.on("SIGINT"', 'process.on("SIGTERM"']) {
      expect(loopBody, needle).toContain(needle);
    }

    const optionsBody = enclosingBody(supervisorSrc, "function buildSupervisorLoopOptions(");
    expect(optionsBody).toContain("if (!once) {");
    expect(optionsBody).toContain("source-staleness reload ARMED at ");

    const bannerBody = enclosingBody(supervisorSrc, "function printLoopBanner(");
    expect(bannerBody).toContain("if (!flags.quiet)");
    expect(bannerBody).toContain("flags.noWorkloadsConflict");

    const runBody = enclosingBody(supervisorSrc, "export async function runSupervisor(");
    expect(runBody).toContain("resolveWorkloadTargetsAtStartup(flags.workloads, process.env);");
    expect(
      runBody.indexOf("resolveWorkloadTargetsAtStartup(flags.workloads, process.env);"),
    ).toBeLessThan(runBody.indexOf("runSupervisorLoop(flags, journalPath, once)"));

    const startupBody = enclosingBody(
      supervisorSrc,
      "export function resolveWorkloadTargetsAtStartup(",
    );
    expect(startupBody).toContain("resolveWorkloadUrl(target.name, target.endpoint, env, deps)");

    const urlBody = enclosingBody(supervisorSrc, "export function resolveWorkloadUrl(");
    expect(urlBody).toContain(": workloadStore.loadWorkloadByName(workloadName));");
    expect(urlBody).not.toContain("workloadStore.loadWorkloadByNameAny");

    expect(storeSrc).toContain(
      "export function loadWorkloadByName(name: string, dir: string = defaultWorkloadsDir()): ModelRun {",
    );
    expect(storeSrc).toContain("return ModelRunSchema.parse(parsed);");

    for (const needle of [
      "source revision changed since startup (was ",
      " — reloading",
      'kind: "fleet-source-stale"',
      'kind: "fleet-tick-error"',
      "failed to write tick error journal entry: ",
    ]) {
      expect(loopSrc, needle).toContain(needle);
    }
    expect(loopSrc.split("process.stderr.write(").length - 1).toBe(2);
  });

  test("S4 cited paths are exact and exist", () => {
    expect(section.length, "section present").toBeGreaterThan(0);
    const cited = [
      ...new Set([...section.matchAll(/`((?:packages|docs)\/[^`\s]+)`/g)].map((m) => m[1] ?? "")),
    ].sort();
    expect(cited).toEqual(CITED_PATHS);
    for (const path of CITED_PATHS) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
