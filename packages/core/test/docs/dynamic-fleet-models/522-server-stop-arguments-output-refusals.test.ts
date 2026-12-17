// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(sectionBody(/^### Arguments, output and refusals of server stop$/) ?? "");

const serverCmdSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/server.ts"));
const workloadResolveSrc = readOrEmpty(
  join(REPO, "packages/cli/src/commands/_workload-resolve.ts"),
);
const dispatcherSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
const coreServerSrc = readOrEmpty(join(REPO, "packages/core/src/server.ts"));

const SENTENCES = [
  "Part of #522.",
  "`llamactl server stop [--name <workload>] [--grace=<s>] [--json]`",
  "Only the `=` form of `--grace` is read; `--grace 10` with a space is refused as `Unknown flag: --grace`.",
  "`server stop: --grace must be between 1 and 60`",
  "`server stop: --name requires a value`",
  "`Unexpected argument '<arg>'; use --name <workload>`",
  "`Unknown flag: <arg>`",
  "`server stop: no live workloads; pass --name <workload>`",
  "`server stop: multiple workloads live (<names>); pass --name <workload>`",
  "`server stop: multiple workloads on this node (<names>); pass --name <workload>`",
  "`server stop: no workloads assigned to node <node>; pass --name <workload>`",
  "`server stop: call to 'local' failed: <message>`",
  "`server stop: remote call to '<node>' failed: <message>`",
  "When the remote node comes only from the context default, its name is empty and the label prints as `remote call to ''`.",
  "A successful stop prints `stopped pid=<pid>` on stdout, or `stopped pid=none` when the record carried no PID, with a ` (SIGKILL)` suffix when SIGKILL was issued.",
  "`server stop: node <node> refused to stop <workload> (<reason>: <ids>); nothing was stopped`",
  "The managed stop refusals are `ManagedStopIntentRequired`, `ManagedStopGenerationUnverified`, `ManagedStopReleaseUnverified`, `TransitionUnavailable` and `NodeBusy`.",
  "Text mode still exits 0 when `stopped` is false.",
  "`--json` exits 1 only when `refused` is set.",
] as const;

describe("#522 the server stop arguments, output and refusals", () => {
  test("D1: section placement is between get workloads and download", () => {
    const heading = doc.indexOf("\n### Arguments, output and refusals of server stop\n");
    const prev = doc.indexOf(
      "\n### Arguments and refusals for get workloads and describe workload\n",
    );
    const next = doc.indexOf("\n## Download, checksum and rollback\n");

    expect(heading, "section heading").toBeGreaterThanOrEqual(0);
    expect(prev, "get workloads heading").toBeGreaterThanOrEqual(0);
    expect(next, "download heading").toBeGreaterThanOrEqual(0);
    expect(prev, "get workloads heading before section").toBeLessThan(heading);
    expect(heading, "section before download section").toBeLessThan(next);
  });

  test("D2: exact operator-facing sentences are documented", () => {
    for (const sentence of SENTENCES) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("D3: quoted strings remain wired in source", () => {
    for (const needle of [
      "stop [--name <workload>] [--grace=<s>] [--json]",
      "const MAX_GRACE_SECONDS = 60;",
      "`server stop: --grace must be between 1 and ${String(MAX_GRACE_SECONDS)}`",
      "graceSeconds: 5,",
      'arg.startsWith("--grace=")',
      "`${label}: --name requires a value`",
      "Unexpected argument '${arg}'; use --name <workload>",
      "`Unknown flag: ${arg}\\n`",
      '`stopped pid=${String(result.pid ?? "none")}${result.killed ? " (SIGKILL)" : ""}\\n`',
      "return refused !== undefined ? 1 : 0;",
      "); nothing was stopped\\n`",
      "stopRefusalLine(resolveEffectiveNodeName(), workload, refused)",
      "`server stop: ${dispatchFailureLabel()} failed: ",
      "if (isLocalDispatch()) return `call to '${nodeName ?? \"local\"}'`;",
      "return `remote call to '${nodeName ?? \"\"}'`;",
    ]) {
      expect(serverCmdSrc, needle).toContain(needle);
    }
    for (const needle of [
      "no live workloads; pass --name <workload>",
      "multiple workloads live (",
      "multiple workloads on this node (",
      "no workloads assigned to node ${node}; pass --name <workload>",
    ]) {
      expect(workloadResolveSrc, needle).toContain(needle);
    }
    for (const needle of [
      'return ctx?.defaultNode ?? "local";',
      "return node.endpoint === LOCAL_NODE_ENDPOINT;",
    ]) {
      expect(dispatcherSrc, needle).toContain(needle);
    }
    for (const needle of [
      "graceSeconds: z.number().int().positive().max(60).optional()",
      'managedRefusal: "ManagedStopIntentRequired"',
      'managedRefusal: "ManagedStopReleaseUnverified"',
      "function stopTransitionRefusal(detail: string)",
      'return detail === "TransitionUnavailable" || detail === "NodeBusy"',
    ]) {
      expect(routerSrc, needle).toContain(needle);
    }
    for (const needle of [
      "export interface StopServerResult",
      '"ManagedStopGenerationUnverified"',
      '| "NodeBusy";',
    ]) {
      expect(coreServerSrc, needle).toContain(needle);
    }
  });

  test("D4: cited repository paths are exact and exist", () => {
    const expected = [
      "packages/cli/src/commands/server.ts",
      "packages/cli/src/commands/_workload-resolve.ts",
      "packages/cli/src/dispatcher.ts",
      "packages/remote/src/router.ts",
      "packages/core/src/server.ts",
    ];
    const cited = [...section.matchAll(/`(packages\/[^`]+?\.ts)`/g)].map((match) => match[1] ?? "");

    for (const path of expected) {
      expect(cited, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    for (const path of cited) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });

  test("D5: refusal exit wording guard and --name swallows the next argument", () => {
    expect(section).not.toContain("exits 1 when `stopped` is false");
    expect(section).toContain("--name --json");
  });
});
