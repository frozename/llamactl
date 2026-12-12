// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(sectionBody(/^### Arguments, output and refusals of server status$/) ?? "");

const serverCliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/server.ts"));
const workloadResolveSrc = readOrEmpty(
  join(REPO, "packages/cli/src/commands/_workload-resolve.ts"),
);
const dispatcherSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const coreServerSrc = readOrEmpty(join(REPO, "packages/core/src/server.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));

const SENTENCES = [
  "Part of #522.",
  "`llamactl server status [--name <workload>] [--json]`",
  "It starts and stops nothing.",
  "when the effective node (`--node`/`-n`, or the context's default node) is not local",
  "`--cluster-config`",
  "The argv is read left to right and the first error wins.",
  "`server status: --name requires a value`",
  "`--name --json` names a workload called `--json`",
  "`-h` or `--help` prints the whole `llamactl server` usage on stdout and exits 0",
  "`Unknown flag: <flag>`",
  "a bare `--` included",
  "`Unexpected argument '<arg>'; use --name <workload>`",
  "`no live workloads; pass --name <workload>`",
  "`multiple workloads live (<names>); pass --name <workload>`",
  "`multiple workloads on this node (<names>); pass --name <workload>`",
  "`no workloads assigned to node <node>; pass --name <workload>`",
  "`server status: remote call to '<node>' failed: <message>`",
  "reads empty (`''`) when the node comes from the context's default node",
  "`state=up` or `state=down`",
  "`advertised=<url>` only when the advertised endpoint differs from `endpoint`",
  "`pid=<pid>` or `pid=none`",
  "`http=<code>` or `http=unreachable`",
  "`foreign=port held by pid <pid|unknown> — not the recorded server (llamactl owns no route)`",
  'only `--json` shows `"identityUnknown": true`',
  "`listenerPid`",
  "`tunedProfile`",
  "The command exits 0 for `up` and 1 for `down`, in both forms.",
  "The `foreign` and `qualification` lines never change the exit code: the exit code follows `state` alone.",
  "`Unknown server subcommand: <subcommand>`",
  "`llamactl server` with no subcommand prints the usage on stdout and exits 1",
] as const;

describe("#522 server status arguments, output and refusals", () => {
  test("S1: section placement is between qualification flag server status and keep-alive status", () => {
    const heading = doc.indexOf("\n### Arguments, output and refusals of server status\n");
    const prev = doc.indexOf("\n### Reading the qualification flag in server status\n");
    const next = doc.indexOf("\n### Reading the qualification flag in keep-alive status\n");

    expect(heading, "section heading").toBeGreaterThanOrEqual(0);
    expect(prev, "qualification flag server status heading").toBeGreaterThanOrEqual(0);
    expect(next, "qualification flag keep-alive status heading").toBeGreaterThanOrEqual(0);
    expect(prev, "qualification flag server status heading before section").toBeLessThan(heading);
    expect(heading, "section before qualification flag keep-alive status").toBeLessThan(next);
  });

  test("S2: exact operator-facing sentences are documented", () => {
    for (const sentence of SENTENCES) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("S2b: the removed false exit-code example stays out", () => {
    expect(section).not.toContain("still exits 0");
  });

  test("S3: quoted strings remain wired in source", () => {
    for (const needle of [
      "--name requires a value",
      "`Unknown flag: ${arg}\\n`",
      "Unexpected argument '${arg}'; use --name <workload>",
      "failed: ${(err as Error).message}",
      "`server status: remote call to '${getGlobals().nodeName ?? \"\"}' failed: ",
      "`state=${status.state}`",
      "`endpoint=${status.endpoint}`",
      "`advertised=${status.advertisedEndpoint}`",
      '`pid=${String(status.pid ?? "none")}`',
      '`http=${String(status.health.httpCode ?? "unreachable")}`',
      "`rel=${status.rel}`",
      "not the recorded server (llamactl owns no route)",
      "JSON.stringify({ ...status, ...flag }, null, 2)",
      'return status.state === "up" ? 0 : 1;',
      "Unknown server subcommand: ",
      "return sub ? 0 : 1;",
    ]) {
      expect(serverCliSrc, needle).toContain(needle);
    }
    for (const needle of [
      "no live workloads; pass --name <workload>",
      "multiple workloads live (",
      "multiple workloads on this node (",
      "no workloads assigned to node ",
    ]) {
      expect(workloadResolveSrc, needle).toContain(needle);
    }
    for (const needle of [
      "export function extractGlobalFlags",
      '"-n": "nodeName"',
      '"--cluster-config": "configPath"',
    ]) {
      expect(dispatcherSrc, needle).toContain(needle);
    }
    for (const needle of [
      'reachable || pid !== null ? "up" : "down"',
      "removeServerState(resolved, key);",
      "identityUnknown,",
    ]) {
      expect(coreServerSrc, needle).toContain(needle);
    }
    expect(routerSrc).toContain("serverStatus: t.procedure");
  });

  test("S4: cited repository paths are exact and exist", () => {
    const expected = [
      "packages/cli/src/commands/server.ts",
      "packages/cli/src/commands/_workload-resolve.ts",
      "packages/cli/src/dispatcher.ts",
      "packages/core/src/server.ts",
      "packages/remote/src/router.ts",
      "packages/cli/test/server.test.ts",
      "packages/cli/test/server-status-qualification.test.ts",
    ];
    const cited = [...section.matchAll(/`(packages\/[^`]+\.ts)`/g)]
      .map((match) => match[1])
      .filter((match): match is string => match !== undefined);

    for (const path of expected) {
      expect(cited, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    for (const path of cited) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
