// Part of #522: delete workload arguments, output and refusals
import { describe, expect, test } from "bun:test";
import { join, resolve, sep } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const RAW = sectionBody(/^### Arguments, output and refusals of delete workload$/);
const S = flat(RAW ?? "");

const WL = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
const STORE = readOrEmpty(join(REPO, "packages/remote/src/workload/store.ts"));
const MR = readOrEmpty(join(REPO, "packages/core/src/residency/managed-runtime.ts"));
const DISP = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const RES = readOrEmpty(join(REPO, "docs/dynamic-residency.md"));

const PINNED = [
  "packages/cli/src/commands/workload.ts",
  "packages/remote/src/workload/store.ts",
  "packages/core/src/residency/managed-runtime.ts",
  "packages/cli/src/dispatcher.ts",
  "packages/cli/test/workload-cli-args.test.ts",
  "packages/cli/test/workload-delete.test.ts",
] as const;

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

describe("#522 delete workload arguments, output and refusals", () => {
  test("placement: after the exclusive-window warning and before downloads", () => {
    expect(RAW, "missing section").toBeDefined();

    const heading = "### Arguments, output and refusals of delete workload";
    const headingAt = doc.indexOf(heading);
    const phraseAt = doc.indexOf("Never run two group members at once");
    const runbookAt = doc.indexOf("## Exclusive-window runbook");
    const describeAt = doc.indexOf(
      "### Arguments and refusals for get workloads and describe workload",
    );
    const downloadAt = doc.indexOf("## Download, checksum and rollback");

    expect(phraseAt, "warning is inside the runbook").toBeGreaterThan(runbookAt);
    expect(headingAt, "heading follows the warning").toBeGreaterThan(phraseAt);
    expect(headingAt, "heading precedes the describe section").toBeLessThan(describeAt);
    expect(headingAt, "heading precedes downloads").toBeLessThan(downloadAt);

    const runbookLineEnd = doc.indexOf("\n", runbookAt);
    const between = doc.slice(runbookLineEnd + 1, headingAt);
    expect(
      between.split("\n").some((line) => line.startsWith("## ")),
      "no level-two heading between the runbook and this section",
    ).toBe(false);
  });

  test("argument parsing: flags scan, help and unknown-argument refusals", () => {
    expect(RAW, "missing section").toBeDefined();

    const parseBody = enclosingBody(WL, "function parseDeleteArgs(");
    for (const needle of [
      '"--keep-running"',
      '"--force"',
      "process.stdout.write(DELETE_USAGE);",
      "return { exit: 0 };",
      "`delete: unknown argument ${arg}\\n`",
    ]) {
      expect(parseBody, needle).toContain(needle);
    }

    const runDeleteBody = enclosingBody(WL, "export async function runDelete(");
    for (const needle of [
      "const [kind, name, ...rest] = args;",
      "parseDeleteArgs(rest)",
      'kind === "noderun" || kind === "noderuns"',
      'kind !== "workload" && kind !== "workloads"',
    ]) {
      expect(runDeleteBody, needle).toContain(needle);
    }
    expect(
      runDeleteBody.indexOf("parseDeleteArgs(rest)"),
      "arguments parse before kind check",
    ).toBeLessThan(runDeleteBody.indexOf('kind !== "workload"'));
    expect(WL).toContain(
      "const DELETE_USAGE = `Usage: llamactl delete workload <name> [--keep-running] [--force]",
    );

    expectDocNeedles([
      "`llamactl delete workload <name> [--keep-running] [--force]`",
      "`delete workloads`",
      "`delete: unknown argument <arg>`",
      "`delete workload <name> --help`",
      "`delete workload --help`",
      "`delete: workload manifest not found: <workloads-dir>/--help.yaml`",
      "`llamactl delete --help`",
      "exits 0",
      "exits 1",
    ]);
  });

  test("managed-runtime gate runs before name resolution and escapes are refused", () => {
    expect(RAW, "missing section").toBeDefined();

    const runDeleteBody = enclosingBody(WL, "export async function runDelete(");
    expect(runDeleteBody).toContain("hasManagedRuntimeMarker(resolveEnv().LOCAL_AI_RUNTIME_DIR)");
    expect(runDeleteBody).toContain("delete: ManagedWorkloadRetirementRequired\\n");
    expect(MR).toContain("managed-residency-v1");
    expect(MR).toContain('!== "ENOENT"');

    const noderunAt = runDeleteBody.indexOf('kind === "noderun" || kind === "noderuns"');
    const markerAt = runDeleteBody.indexOf("hasManagedRuntimeMarker(");
    const loadAt = runDeleteBody.indexOf("workloadStore.loadWorkloadByNameAny(name)");
    expect(noderunAt, "noderun branch present").toBeGreaterThanOrEqual(0);
    expect(markerAt, "managed-runtime gate present").toBeGreaterThanOrEqual(0);
    expect(loadAt, "store load present").toBeGreaterThanOrEqual(0);
    expect(noderunAt, "noderun branch precedes the gate").toBeLessThan(markerAt);
    expect(markerAt, "gate precedes store load").toBeLessThan(loadAt);

    const loadAnyBody = enclosingBody(STORE, "export function loadWorkloadByNameAny(");
    expect(loadAnyBody).toContain("`workload manifest not found: ${path}`");
    expect(loadAnyBody).toContain("ensureWorkloadPathWithinDir(workloadPath(name, dir), dir)");

    const ensureBody = enclosingBody(STORE, "function ensureWorkloadPathWithinDir(");
    expect(ensureBody).toContain(
      "`workload path escapes workloads dir: ${resolvedPath} not within ${resolvedDir}`",
    );

    expectDocNeedles([
      "`delete: ManagedWorkloadRetirementRequired`",
      "`managed-residency-v1`",
      "`LOCAL_AI_RUNTIME_DIR`",
      "`LLAMACTL_WORKLOADS_DIR`",
      "`delete workload sub/../../x`",
      "`delete: workload path escapes workloads dir: <path> not within <dir>`",
    ]);

    const dir = resolve("/tmp/llamactl-doc-del/workloads");
    expect(resolve(join(dir, "sub/../../x.yaml")).startsWith(dir + sep)).toBe(false);
    expect(resolve(join(dir, "sub/../x.yaml")).startsWith(dir + sep)).toBe(true);
  });

  test("ModelRun stop path: deadline, rel match, refusals and warnings", () => {
    expect(RAW, "missing section").toBeDefined();

    const serverBody = enclosingBody(WL, "async function stopModelRunServer(");
    for (const needle of [
      "withNodeQueryDeadline(manifest.spec.node, () =>",
      "workloadStatusEndpoint.serverStatusQueryInput(",
      "manifest.spec.endpoint",
      'status.state === "up" && status.rel === manifest.spec.target.value',
      "graceSeconds: 5",
      "`stopped server on node ${manifest.spec.node}\\n`",
      "skipped stop: node ${manifest.spec.node} is running a different rel",
      "err instanceof NodeQueryDeadlineError && !force",
      "did not answer the status query in time",
      "`warning: failed to reach node ${manifest.spec.node}: ${(err as Error).message}\\n`",
    ]) {
      expect(serverBody, needle).toContain(needle);
    }
    expect(
      serverBody.split("withNodeQueryDeadline").length - 1,
      "only the status query carries the deadline; serverStop must not",
    ).toBe(1);
    const stopAt = serverBody.indexOf("client.serverStop.mutate");
    expect(stopAt, "serverStop present").toBeGreaterThanOrEqual(0);
    expect(
      serverBody.indexOf("withNodeQueryDeadline", stopAt),
      "no deadline wraps the serverStop call",
    ).toBe(-1);

    const refusalBody = enclosingBody(WL, "function modelRunStopRefusalLine(");
    expect(refusalBody).toContain("manifest preserved");
    expect(refusalBody).toContain("(pid identity unverifiable)");

    const workersBody = enclosingBody(WL, "async function stopModelRunWorkers(");
    for (const needle of [
      "[...manifest.spec.workers].reverse()",
      "graceSeconds: 3",
      "stopped rpc-server on worker",
      "warning: failed to stop rpc-server on",
    ]) {
      expect(workersBody, needle).toContain(needle);
    }

    const deleteBody = enclosingBody(WL, "async function deleteModelRun(");
    expect(deleteBody).toContain("`deleted modelrun/${name}\\n`");
    expect(deleteBody).toContain("`delete: workload '${name}' not found in store\\n`");
    expect(WL).toContain("const GET_NODE_QUERY_TIMEOUT_MS = 10_000;");
    expect(WL).toContain("rpcTimeouts?.queryMs");

    expectDocNeedles([
      "`stopped server on node <node>`",
      "`skipped stop: node <node> is running a different rel (<rel>)`",
      "`delete: node <node> refused to stop (<reason>: <ids>); manifest preserved`",
      "`delete: node <node> refused to stop (pid identity unverifiable); manifest preserved`",
      "`delete: node <node> did not answer the status query in time (<message>); manifest preserved. Retry, or pass --force to delete anyway (its server may keep running).`",
      "`warning: failed to reach node <node>: <message>`",
      "`stopped rpc-server on worker <node>`",
      "`warning: failed to stop rpc-server on <node>: <message>`",
      "`deleted modelrun/<name>`",
      "10 s",
      "`rpcTimeouts.queryMs`",
      "reverse",
      "`--force`",
      "never proves",
    ]);

    expect(RES).toContain(
      "`delete: node <node> refused to stop (<reason>: <ids>); manifest preserved`",
    );
  });

  test("ModelHost path: stop refusal preserves state, no deadline, no --force", () => {
    expect(RAW, "missing section").toBeDefined();

    const stopBody = enclosingBody(WL, "async function stopModelHostBeforeDelete(");
    for (const needle of [
      "client.modelHostStop.mutate",
      '"stop refused"',
      "manifest and runtime state preserved",
      "stopped modelhost on node",
      "warning: failed to reach node",
      "rmSync(workloadRuntimeDir(resolveEnv(), { name: manifest.metadata.name })",
    ]) {
      expect(stopBody, needle).toContain(needle);
    }
    expect(stopBody, "no deadline on the modelhost stop path").not.toContain(
      "withNodeQueryDeadline",
    );

    const hostBody = enclosingBody(WL, "async function deleteModelHost(");
    expect(hostBody).toContain("if (!keepRunning && !(await stopModelHostBeforeDelete(manifest)))");
    expect(hostBody).toContain("`deleted modelhost/${name}\\n`");
    expect(hostBody, "deleteModelHost takes no force parameter").not.toContain("force");

    expectDocNeedles([
      "`delete: node <node> refused to stop (<reason>); manifest and runtime state preserved`",
      "`stop refused`",
      "`stopped modelhost on node <node>`",
      "`deleted modelhost/<name>`",
      "`--keep-running`",
      "runtime dir",
      "no deadline",
      "`--force` has no effect on a ModelHost.",
    ]);
  });

  test("store delete drops the manifest and the controller history", () => {
    expect(RAW, "missing section").toBeDefined();

    const deleteBody = enclosingBody(STORE, "export function deleteWorkload(");
    expect(deleteBody).toContain("rmSync(path, { force: true });");
    expect(deleteBody).toContain("removeControllerHostHistory(dir, node, name)");

    expectDocNeedles(["`delete: workload '<name>' not found in store`", "controller history"]);
  });

  test("noderun delete and global flags route through the dispatcher", () => {
    expect(RAW, "missing section").toBeDefined();

    const noderunBody = enclosingBody(WL, "function deleteNodeRunByName(");
    expect(noderunBody).toContain("`delete: noderun ${name} not found\\n`");
    expect(noderunBody).toContain("`deleted noderun/${name}\\n`");
    expect(DISP).toContain('"--node": "nodeName"');
    expect(DISP).toContain('"-n": "nodeName"');
    expect(DISP).toContain('"--context": "contextName"');
    expect(DISP).toContain('"--cluster-config": "configPath"');

    expectDocNeedles([
      "`delete noderun <name>`",
      "`deleted noderun/<name>`",
      "`delete: noderun <name> not found`",
      "`extractGlobalFlags`",
      "`extractGlobalFlags` removes `--node` (or `-n`), `--context` and `--cluster-config` before `runDelete` runs.",
      "`spec.node`",
    ]);
  });

  test("every behaviour sentence is pinned verbatim", () => {
    expect(RAW, "missing section").toBeDefined();

    const runDeleteBody = enclosingBody(WL, "export async function runDelete(");
    expect(runDeleteBody).toContain("`delete: ${(err as Error).message}\\n`");
    expect(enclosingBody(STORE, "export function defaultWorkloadsDir(")).toContain(
      'join(base, "workloads")',
    );

    expectDocNeedles([
      "`runDelete` takes the first two arguments as kind and name, and `parseDeleteArgs` parses only what follows them; it runs before the kind check.",
      "Within those arguments, `--keep-running` and `--force` are flags, and `-h` or `--help` prints the usage on stdout and exits 0.",
      "Anything else, a second positional included, prints `delete: unknown argument <arg>` on stderr and exits 1, and the first bad argument wins.",
      "Because parsing comes first, `delete workload <name> --help` prints help even when the name does not exist.",
      "A bare `delete workload --help` reads `--help` as the name and exits 1 with `delete: workload manifest not found: <workloads-dir>/--help.yaml`.",
      "A missing or unknown kind, or a missing name, prints the usage on stderr and exits 1; that includes `llamactl delete --help`.",
      "`delete noderun <name>` (or `noderuns`) is a separate kind.",
      "It prints `deleted noderun/<name>`, or `delete: noderun <name> not found` and exits 1.",
      "It is not gated by the managed marker.",
      "For the workload kind, before any manifest is read, the CLI checks its own `LOCAL_AI_RUNTIME_DIR` for a `managed-residency-v1` file (`hasManagedRuntimeMarker`).",
      "If the file is present, the CLI prints `delete: ManagedWorkloadRetirementRequired` and exits 1; any lstat error other than ENOENT also counts as present.",
      "The manifest is `<name>.yaml` under `LLAMACTL_WORKLOADS_DIR`, or under `workloads` in the llamactl home when the variable is unset.",
      "ModelHosts share that directory.",
      "An absent file is refused as `delete: workload manifest not found: <path>`.",
      "A manifest that fails schema parsing is refused with `delete: ` plus the parser message.",
      "Unless `--keep-running`, the ModelRun path queries serverStatus on the manifest's `spec.node`, passing the manifest's `spec.endpoint` when it sets one, bounded by a deadline: the node's `rpcTimeouts.queryMs` in the kubeconfig, else 10 s.",
      "When the node reports state up and the running rel equals the manifest's target, the CLI calls the agent's serverStop procedure (the one `server stop` uses) with a 5 s grace and prints `stopped server on node <node>`.",
      "Up with a different rel prints `skipped stop: node <node> is running a different rel (<rel>)` (`unknown` when the rel is absent) and leaves that server alone; any other state prints nothing.",
      "A refused stop keeps the manifest and exits 1:",
      "where the reason is one of LeasesActive, DrainInProgress, SessionsActive or SessionsUnknown and `: <ids>` is dropped when the list is empty;",
      "manifest preserved. Retry, or pass --force to delete anyway (its server may keep running).` and exits 1.",
      "With `--force`, a missed deadline — like any other failure of the status or stop call, including serverStop throwing — only prints `warning: failed to reach node <node>: <message>` on stderr, and the delete continues.",
      "Then rpc-server workers are stopped in reverse spec order with a 3 s grace: each success prints `stopped rpc-server on worker <node>` and a failure prints `warning: failed to stop rpc-server on <node>: <message>`, which is best effort and does not stop the delete.",
      "Then the manifest is removed and the CLI prints `deleted modelrun/<name>` with exit 0.",
      "`--keep-running` skips both the server stop and the worker stops.",
      "Unless `--keep-running`, the ModelHost path calls modelHostStop on `spec.node` with no deadline.",
      "where `<reason>` is the reply's error or `stop refused`, and exits 1.",
      "Success prints `stopped modelhost on node <node>`; a thrown call prints `warning: failed to reach node <node>: <message>` and continues.",
      "Then the workload's runtime dir under the CLI machine's runtime dir is removed, then the manifest goes, and the CLI prints `deleted modelhost/<name>`.",
      "`--keep-running` skips the stop and keeps the runtime dir.",
      "The store delete removes the manifest file and, for a ModelHost, its controller history (#308).",
      "A file that vanished between the load and the delete prints `delete: workload '<name>' not found in store` and exits 1.",
      "`--node` neither redirects nor is refused: every stop goes to the manifest's `spec.node`.",
      "Operator note: an exit 0 after a warning never proves the engine is down; check with `llamactl residency status --node <node>`.",
      "To exit a window, prefer `llamactl disable` (step 9) over delete, which also drops the manifest.",
    ]);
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
