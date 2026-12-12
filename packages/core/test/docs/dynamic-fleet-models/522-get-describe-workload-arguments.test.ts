// Part of #522: get workloads and describe workload arguments
import { describe, expect, test } from "bun:test";
import { join, resolve, sep } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Arguments and refusals for get workloads and describe workload$/);
const S = flat(RAW ?? "");

const WL = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
const STORE = readOrEmpty(join(REPO, "packages/remote/src/workload/store.ts"));
const DISP = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));

const G = flat(sectionBody(/^### Reading the qualification flag in get workloads$/) ?? "");

const PINNED = [
  "packages/cli/src/commands/workload.ts",
  "packages/remote/src/workload/store.ts",
  "packages/cli/src/dispatcher.ts",
] as const;

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

describe("#522 get workloads and describe workload arguments", () => {
  test("placement: after the exclusive-window warning and before downloads", () => {
    expect(RAW, "missing section").toBeDefined();

    const heading = "### Arguments and refusals for get workloads and describe workload";
    const headingAt = doc.indexOf(heading);
    const phraseAt = doc.indexOf("Never run two group members at once");
    const runbookAt = doc.indexOf("## Exclusive-window runbook");
    const downloadAt = doc.indexOf("## Download, checksum and rollback");

    expect(phraseAt, "warning is inside the runbook").toBeGreaterThan(runbookAt);
    expect(headingAt, "heading follows the warning").toBeGreaterThan(phraseAt);
    expect(headingAt, "heading precedes downloads").toBeLessThan(downloadAt);

    const runbookLineEnd = doc.indexOf("\n", runbookAt);
    const between = doc.slice(runbookLineEnd + 1, headingAt);
    expect(
      between.split("\n").some((line) => line.startsWith("## ")),
      "no level-two heading between the runbook and this section",
    ).toBe(false);
  });

  test("get workloads arguments: scan order, help and refusals", () => {
    expect(RAW, "missing section").toBeDefined();

    const body = enclosingBody(WL, "export async function runGet(");
    for (const needle of [
      "const [sub, ...rest] = args;",
      'if (arg === "--json") json = true;',
      "process.stdout.write(GET_USAGE);",
      "`get: unknown argument ${arg}\\n`",
      "process.stderr.write(GET_USAGE);",
      'sub !== "workloads" && sub !== "workload"',
    ]) {
      expect(body, needle).toContain(needle);
    }
    expect(
      body.indexOf("get: unknown argument"),
      "arguments scan before subcommand check",
    ).toBeLessThan(body.indexOf('sub !== "workloads"'));
    expect(WL).toContain("const GET_USAGE = `Usage: llamactl get workloads [--json]");

    expectDocNeedles([
      "`llamactl get workloads [--json]`",
      "`get workload`",
      "`-h`",
      "`--help`",
      "`get: unknown argument <arg>`",
      "left to right",
      "exits 0",
      "exits 1",
      "`llamactl get --help` prints the usage on stderr and exits 1",
      "`llamactl get bogus --help` prints the usage on stdout and exits 0",
      "even when a row reads `Unreachable`",
    ]);
  });

  test("describe workload arguments: parse order, help and refusals", () => {
    expect(RAW, "missing section").toBeDefined();

    const parseBody = enclosingBody(WL, "function parseDescribeArgs(");
    for (const needle of [
      "process.stdout.write(DESCRIBE_USAGE);",
      "return { exit: 0 };",
      "`describe: unknown argument ${arg}\\n`",
      "return { exit: 1 };",
    ]) {
      expect(parseBody, needle).toContain(needle);
    }

    const describeBody = enclosingBody(WL, "export async function runDescribe(");
    for (const needle of [
      "const [kind, name, ...rest] = args;",
      "const parsed = parseDescribeArgs(rest);",
      'kind !== "workload" && kind !== "workloads"',
      "if (!name) {",
    ]) {
      expect(describeBody, needle).toContain(needle);
    }
    expect(
      describeBody.indexOf("parseDescribeArgs(rest)"),
      "arguments parse before kind check",
    ).toBeLessThan(describeBody.indexOf('kind !== "workload"'));

    const workloadBody = enclosingBody(WL, "async function runDescribeWorkload(");
    expect(workloadBody).toContain("manifest = workloadStore.loadWorkloadByNameAny(name);");
    expect(workloadBody).toContain("`describe: ${(err as Error).message}\\n`");

    expectDocNeedles([
      "`llamactl describe workload <name> [--json]`",
      "`describe workloads`",
      "`describe workload <name> --help`",
      "`describe workload --help`",
      "`describe: workload manifest not found: <workloads-dir>/--help.yaml`",
      "`describe workload --json <name>`",
      "`describe: unknown argument <name>`",
      "`llamactl describe --help`",
      "`describe: unknown argument <arg>`",
    ]);
  });

  test("name resolution uses the workloads dir and refuses escapes", () => {
    expect(RAW, "missing section").toBeDefined();

    const loadAnyBody = enclosingBody(STORE, "export function loadWorkloadByNameAny(");
    expect(loadAnyBody).toContain("`workload manifest not found: ${path}`");
    expect(loadAnyBody).toContain("ensureWorkloadPathWithinDir(workloadPath(name, dir), dir)");

    const ensureBody = enclosingBody(STORE, "function ensureWorkloadPathWithinDir(");
    expect(ensureBody).toContain(
      "`workload path escapes workloads dir: ${resolvedPath} not within ${resolvedDir}`",
    );

    const dirBody = enclosingBody(STORE, "export function defaultWorkloadsDir(");
    expect(dirBody).toContain('env["LLAMACTL_WORKLOADS_DIR"]');
    expect(dirBody).toContain('join(base, "workloads")');

    expectDocNeedles([
      "`LLAMACTL_WORKLOADS_DIR`",
      "`<name>.yaml`",
      "`describe workload sub/../../x`",
      "`describe: workload path escapes workloads dir: <path> not within <dir>`",
    ]);

    const dir = resolve("/tmp/llamactl-doc-wl/workloads");
    expect(resolve(join(dir, "sub/../../x.yaml")).startsWith(dir + sep)).toBe(false);
    expect(resolve(join(dir, "sub/../x.yaml")).startsWith(dir + sep)).toBe(true);
  });

  test("node query failure stays exit 0 and keeps the documented JSON shape", () => {
    expect(RAW, "missing section").toBeDefined();

    const bodies = [
      ["runDescribeWorkload", enclosingBody(WL, "async function runDescribeWorkload(")],
      ["runDescribeModelHost", enclosingBody(WL, "async function runDescribeModelHost(")],
    ] as const;
    for (const [label, body] of bodies) {
      expect(body, label).toContain("liveStatus = { error: (err as Error).message };");
      expect(body, label).toContain("return 0;");
      const errorAt = body.indexOf("liveStatus = { error");
      expect(errorAt, `${label} error assignment`).toBeGreaterThanOrEqual(0);
      expect(body.indexOf("return 0;", errorAt), `${label} success return`).toBeGreaterThanOrEqual(
        0,
      );
      expect(
        body.indexOf("return 1;", errorAt),
        `${label} no failure return after node error`,
      ).toBe(-1);
    }

    const hostBody = enclosingBody(WL, "async function runDescribeModelHost(");
    expect(hostBody).toContain("{ manifest, liveStatus, controllerHistory, ...flag }");
    expect(hostBody).toContain("const remote = spec.node !== LOCAL_NODE_ID;");

    const deadlineBody = enclosingBody(WL, "export async function withNodeQueryDeadline<T>(");
    expect(deadlineBody).toContain(
      "`node '${node}' did not answer within ${String(timeoutMs)} ms`",
    );

    expectDocNeedles([
      "`{ manifest, liveStatus }`",
      "`controllerHistory`",
      "`qualificationStage`",
      '`"error"`',
      "`node '<node>' did not answer within <ms> ms`",
      "exits 0 even when",
      "never proves",
    ]);
  });

  test("global flags select the client context but neither filters workloads", () => {
    expect(RAW, "missing section").toBeDefined();

    expect(DISP).toContain('"--node": "nodeName"');
    expect(DISP).toContain('"--context": "contextName"');
    expect(DISP).toContain('"--cluster-config": "configPath"');
    expect(enclosingBody(DISP, "export function extractGlobalFlags(")).not.toBe("");

    expectDocNeedles(["`extractGlobalFlags`", "`--node`", "`spec.node`", "neither filters"]);
  });

  test("qualification section corrects which help invocation prints help", () => {
    expect(RAW, "missing section").toBeDefined();

    expect(G).not.toContain("`get workloads --help` and `describe workload --help` describe it.");
    expect(G).toContain("`describe workload <name> --help`");
    expect(G).toContain("`describe workload --help`");
    expect(G).toContain("(#arguments-and-refusals-for-get-workloads-and-describe-workload)");
  });

  test("cited paths are exactly the pinned implementation files", () => {
    expect(RAW, "missing section").toBeDefined();

    const cited = [...S.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1])
      .filter((token): token is string => token !== undefined)
      .filter((token) => /^packages\/[\w./-]+\.ts$/.test(token));
    for (const token of cited) {
      expect(
        PINNED.some((path) => path === token),
        `${token} is not one of the pinned paths`,
      ).toBe(true);
    }

    for (const path of PINNED) {
      expect(S, path).toContain(`\`${path}\``);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
