// Part of #522: arguments, output and refusals of server start
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(sectionBody(/^### Arguments, output and refusals of server start$/) ?? "");

const serverSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/server.ts"));
const resolveSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/_workload-resolve.ts"));
const flagsSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/_model-source-flags.ts"));
const dispatcherSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const binSrc = readOrEmpty(join(REPO, "packages/cli/src/bin.ts"));
const coreServerSrc = readOrEmpty(join(REPO, "packages/core/src/server.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
const schemaSrc = readOrEmpty(join(REPO, "packages/remote/src/workload/schema.ts"));
const storeSrc = readOrEmpty(join(REPO, "packages/remote/src/workload/store.ts"));

const SENTENCES = [
  "Part of #522.",
  "`llamactl server start <target> [--name <workload>] [--timeout=<s>] [--no-tuned] [--restart] [--json] [-- extra-args]`",
  "`--cluster-config`",
  "its scan stops at the first `--`, so a global flag after `--` is forwarded to llama-server",
  "A global flag with no value, such as a trailing `--node`, prints `--node requires a value`",
  "Flag refusals and help flags are handled left to right and the first one wins.",
  "so `-- --json` forwards `--json` instead of selecting JSON output",
  "without one the target is `current`",
  "``Extra positional args need to follow `--`: <args>``",
  "The extra-positional refusal is checked only after the whole argv is read, so a later help flag or unknown flag takes precedence over it",
  "A single-dash argument other than `-h` counts as a positional",
  "so `--timeout=2.5` waits 2 seconds",
  "is ignored without a message",
  "`--timeout 30` refuses as `Unknown flag: --timeout`",
  "`server start: --name requires a value`",
  "`Unknown flag: <flag>`",
  "`server start: extra args cannot carry <flag>; llama-server takes its model from <target> (<value>), the rel the #517 exclusive residency-group gate checks`",
  "so `--hf_repo=x` is reported as `--hf-repo`",
  "before any manifest is written or any call is made",
  "`server start: multiple workloads live (<names>); pass --name <workload>`",
  "`server start: multiple workloads on this node (<names>); pass --name <workload>`",
  "`imperative-<ms>`",
  "it never reuses a workload already assigned there",
  "`restartPolicy` is `Always`",
  "`^[a-z0-9][-a-z0-9]{0,62}$`",
  "The health wait must be at most 600 seconds.",
  "the save throws a validation error that `runStart` does not catch",
  "before any call and with nothing saved",
  "`--name Foo`, `--name a_b`, `--name --json` and `--timeout=601` all stop this way",
  "so it stays saved when the start fails, is refused or the call itself fails",
  "`ManagedRestartUnavailable`",
  "`waiting ... attempt=<n> http=<code>`",
  "`exited code=<code>`",
  "`server start: call to '<node>' failed: <message>`",
  "`server start: remote call to '<node>' failed: <message>`",
  "`llama-server up pid=<pid> endpoint=<url>`",
  "`server failed to start`",
  "`preDispatchRefusal`",
  "The command exits 0 when `ok` is true and 1 otherwise, in both forms.",
] as const;

const CITED = [
  "packages/cli/src/commands/_model-source-flags.ts",
  "packages/cli/src/commands/_workload-resolve.ts",
  "packages/cli/src/commands/server.ts",
  "packages/cli/src/dispatcher.ts",
  "packages/cli/test/server-residency-dispatch.test.ts",
  "packages/cli/test/server-start-model-source-flags.test.ts",
  "packages/cli/test/server-start-qualification.test.ts",
  "packages/cli/test/workload-resolve.test.ts",
  "packages/remote/src/router.ts",
  "packages/remote/src/workload/schema.ts",
].sort();

const SERVER_NEEDLES = [
  "`Extra positional args need to follow \\`--\\`: ",
  'const target = draft.positional[0] ?? "current";',
  "if (draft.positional.length > 1) {",
  'const n = Number.parseInt(arg.slice("--timeout=".length), 10);',
  "if (Number.isFinite(n) && n > 0) draft.timeoutSeconds = n;",
  "timeoutSeconds: 60,",
  "--name requires a value",
  'if (arg === "-h" || arg === "--help") return { help: true };',
  "`Unknown flag: ${arg}`",
  "extra args cannot carry ${override}; llama-server takes its model from <target> (${parsed.target}), the rel the #517 exclusive residency-group gate checks",
  'restartPolicy: "Always"',
  'return target.includes("/") || target.endsWith(".gguf") ? "rel" : "alias";',
  "`launched pid=${String(e.pid)}\\n`",
  "if (e.attempt % 10 === 0)",
  'e.httpCode ?? "n/a"',
  "`retrying: ${e.reason}\\n`",
  "`ready pid=${String(e.pid)} endpoint=${e.endpoint}\\n`",
  "`timeout pid=${String(e.pid)}\\n`",
  '`exited code=${String(e.code ?? "?")}\\n`',
  "return `call to '${nodeName ?? \"local\"}'`;",
  "return `remote call to '${nodeName ?? \"\"}'`;",
  "`server start: ${dispatchFailureLabel()} failed: ",
  "`llama-server up pid=${String(result.pid)} endpoint=${result.endpoint}",
  '" (adopted)"',
  '" (retried)"',
  'result.error ?? "server failed to start"',
  "return result.ok ? 0 : 1;",
] as const;

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

describe("#522 arguments, output and refusals of server start", () => {
  test("S1: the section sits between the get-workloads and server-status qualification sections", () => {
    const headingAt = doc.indexOf("\n### Arguments, output and refusals of server start\n");
    const getWorkloadsAt = doc.indexOf("\n### Reading the qualification flag in get workloads\n");
    const serverStatusAt = doc.indexOf("\n### Reading the qualification flag in server status\n");

    expect(getWorkloadsAt, "get workloads section").toBeGreaterThanOrEqual(0);
    expect(serverStatusAt, "server status section").toBeGreaterThanOrEqual(0);
    expect(headingAt, "server start section").toBeGreaterThanOrEqual(0);
    expect(headingAt).toBeGreaterThan(getWorkloadsAt);
    expect(headingAt).toBeLessThan(serverStatusAt);
  });

  test("S2: the section pins the documented sentences and drops the false claims", () => {
    for (const sentence of SENTENCES) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
    expect(section).not.toContain("names a workload called");
    expect(section).not.toContain("The argv is read left to right");
  });

  test("S3: the documented strings exist in the cited sources", () => {
    expectNeedles(serverSrc, SERVER_NEEDLES);
    expectNeedles(resolveSrc, [
      "return `imperative-${String(Date.now())}`;",
      "const known = opts?.synthesizeIfEmpty ? [] : names;",
      "if (explicit) return explicit;",
    ]);
    expectNeedles(flagsSrc, ['"--hf-repo"', '"--docker-repo"', 'replaceAll("_", "-")']);
    expectNeedles(dispatcherSrc, [
      "export function extractGlobalFlags",
      '"-n": "nodeName"',
      '"--cluster-config": "configPath"',
      "if (value === undefined) throw new Error(`${key} requires a value`);",
    ]);
    expectNeedles(binSrc, [
      "const { globals, rest } = extractGlobalFlags(process.argv.slice(2));",
      "const code = await main(parsedArgv);",
    ]);
    expectNeedles(schemaSrc, [
      "/^[a-z0-9][-a-z0-9]{0,62}$/,",
      "timeoutSeconds: z.number().int().positive().max(600).default(60),",
    ]);
    expectNeedles(storeSrc, ["const validated = ModelRunSchema.parse(workload);"]);
    expectNeedles(coreServerSrc, ["preDispatchRefusal?: string;", "adopted?: boolean;"]);
    expectNeedles(routerSrc, [
      "serverStart: t.procedure",
      'if (input.restart === true) return { ran: false, detail: "ManagedRestartUnavailable" };',
      "const result = outcome.ran ? outcome.result : serverStartRefusal(input, outcome.detail);",
    ]);

    // The refusal for model-source flags, the workload-name resolution, the
    // manifest save and the start call happen in that order, and the save is
    // not wrapped in a try.
    const body = enclosingBody(
      serverSrc,
      "async function runStart(args: string[]): Promise<number> {",
    );
    expect(body, "runStart body").not.toBe("");
    const flagAt = body.indexOf("modelSourceFlag(parsed.extra)");
    const resolveAt = body.indexOf("resolveWorkloadName(");
    const saveAt = body.indexOf(
      "workloadStore.saveWorkload(buildStartManifest(workload, node, parsed));",
    );
    const callAt = body.indexOf("await fetchStartResult(workload, parsed)");
    expect(flagAt, "modelSourceFlag call").toBeGreaterThanOrEqual(0);
    expect(resolveAt, "resolveWorkloadName call").toBeGreaterThanOrEqual(0);
    expect(saveAt, "saveWorkload call").toBeGreaterThanOrEqual(0);
    expect(callAt, "fetchStartResult call").toBeGreaterThanOrEqual(0);
    expect(resolveAt).toBeGreaterThan(flagAt);
    expect(saveAt).toBeGreaterThan(resolveAt);
    expect(callAt).toBeGreaterThan(saveAt);
    expect(body.slice(Math.max(0, saveAt - 120), saveAt), "no try around the save").not.toContain(
      "try {",
    );
  });

  test("S4: every package path cited by the section exists and matches the pinned set", () => {
    const cited = [
      ...new Set(
        [...section.matchAll(/`((?:packages|docs)\/[^`\s]+)`/g)].map((match) => match[1] ?? ""),
      ),
    ].sort();
    expect(cited).toEqual(CITED);
    for (const path of CITED) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
