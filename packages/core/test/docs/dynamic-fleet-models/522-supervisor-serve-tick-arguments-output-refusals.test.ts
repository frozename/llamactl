// Part of #522: supervisor serve and tick arguments, output and refusals
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const SUPERVISOR_PATH = "packages/cli/src/commands/supervisor.ts";
const LOOP_PATH = "packages/fleet-supervisor/src/loop.ts";
const STORE_PATH = "packages/remote/src/workload/store.ts";
const SCHEMA_PATH = "packages/remote/src/workload/schema.ts";

const supervisorSrc = readOrEmpty(join(REPO, SUPERVISOR_PATH));
const loopSrc = readOrEmpty(join(REPO, LOOP_PATH));
const storeSrc = readOrEmpty(join(REPO, STORE_PATH));
const schemaSrc = readOrEmpty(join(REPO, SCHEMA_PATH));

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
  // Sentence-level pins: each one carries a semantic claim a reword must keep.
  "A negative value refuses with `supervisor: --<flag> must be finite non-negative (got <value>)` on stderr and exit 2.",
  "A non-number, `Infinity` or `-Infinity` falls back silently to the flag's default and never refuses.",
  "(no leading dashes, no value) with exit 2; it never falls back to the default of 5.",
  "keeps the current threshold: the default 2, or the value of an earlier valid `--severity-threshold=`.",
  "An argument that matches no supervisor flag is ignored.",
  "`--limit=-1` refuses serve and tick with `supervisor: --limit must be finite non-negative (got -1)` and exit 2",
  "`--audit=<x>` prints `supervisor audit: --audit is deprecated; use --audit-path` on stderr",
  "It runs after flag parsing, so a flag refusal or the `--audit=<x>` deprecation line comes first, but before every other startup line.",
  "the URL check parses the deployed manifest as a `ModelRun`, whatever `--kind` says. The deployed manifest's kind decides proxy routing, not `--kind`.",
  "A deployed `ModelRun` manifest with `useProxy: true` is probed through the internal proxy, even for a target passed with `--kind=ModelHost`",
  "A target whose deployed manifest is a `ModelHost` always gets",
  "`ModelHost` `useProxy` is not honored at supervisor startup today, a known gap.",
  "`--quiet` suppresses none of these lines.",
  "`--quiet` suppresses only the banner and the executor lines.",
  "Stopping is not immediate: the loop ends after the current tick or wait finishes, which can take up to one interval",
  "Tick and `serve --once` install no signal handlers and exit 0 after their single tick.",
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
  "Unknown arguments are ignored",
  "before any other output",
  "keeps the default 2",
  "applies only to `--kind=ModelRun` targets",
  "supervisor-use-proxy.test.ts",
  "exit 1",
  "stops immediately",
  "is immediate",
  "install signal handlers",
  "suppresses these lines",
];

const CITED_PATHS = [
  "packages/cli/src/commands/supervisor.ts",
  "packages/cli/test/supervisor-numeric-flags.test.ts",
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
    // The proxy decision ignores --kind: resolveWorkloadUrl never sees target.kind.
    expect(urlBody).not.toContain("kind");
    expect(urlBody).toContain("if (manifest.spec.useProxy === true) {");
    expect(schemaSrc).toMatch(
      /export const ModelRunSchema = z\.object\(\{\s+apiVersion: z\.literal\("llamactl\/v1"\),\s+kind: z\.literal\("ModelRun"\),/,
    );

    const numBody = enclosingBody(
      supervisorSrc,
      "export function num(raw: string | undefined, prefix: string, fallback: number): number {",
    );
    expect(numBody.indexOf("if (!Number.isFinite(v)) {")).toBeGreaterThan(-1);
    expect(numBody.indexOf("if (!Number.isFinite(v)) {")).toBeLessThan(
      numBody.indexOf("if (v < 0) {"),
    );
    const runBodyForExit = enclosingBody(supervisorSrc, "export async function runSupervisor(");
    expect(runBodyForExit).toContain("flags = parseFlags(rest);");
    expect(runBodyForExit).toMatch(/console\.error\(\(err as Error\)\.message\);\s+return 2;/);

    const parseBody = enclosingBody(supervisorSrc, "function parseFlags(argv: string[]): Flags {");
    expect(parseBody).toContain("if (hasPrefix(raw, AUDIT_FLAG_PREFIXES)) {");
    expect(supervisorSrc).toContain('const limit = num(raw, "--limit=", 0) || undefined;');
    expect(supervisorSrc).toContain(
      'console.error("supervisor audit: --audit is deprecated; use --audit-path");',
    );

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
