// Part of #522: keep-alive status qualification flag
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/keepAlive.ts"));
const S = sectionBody(/^### Reading the qualification flag in keep-alive status/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

function citedPackagePaths(body: string): string[] {
  const matches = body.match(/\bpackages\/[A-Za-z0-9_./-]+\.ts\b/g) ?? [];
  return [...new Set(matches)].sort();
}

describe("#522 keep-alive status qualification flag", () => {
  test("K1 the section exists between the server-status and promote-private sections", () => {
    const lines = doc.split("\n");
    const serverStatusAt = lines.findIndex((line) =>
      line.startsWith("### Reading the qualification flag in server status"),
    );
    const keepAliveAt = lines.findIndex((line) =>
      line.startsWith("### Reading the qualification flag in keep-alive status"),
    );
    const promotePrivateAt = lines.findIndex((line) =>
      line.startsWith("### Arguments, output and refusals of embersynth promote-private"),
    );

    expect(serverStatusAt).toBeGreaterThanOrEqual(0);
    expect(keepAliveAt).toBeGreaterThanOrEqual(0);
    expect(promotePrivateAt).toBeGreaterThanOrEqual(0);
    expect(serverStatusAt).toBeLessThan(keepAliveAt);
    expect(keepAliveAt).toBeLessThan(promotePrivateAt);
  });

  test("K2 the section pins the command surface and status rendering", () => {
    expectNeedles(section(), [
      "Part of #522.",
      "`llamactl keep-alive status [--json]`",
      "`catalogQualificationStages`",
      "`packages/core/src/workloadRuntime.ts`",
      "`statusStageFlag`",
      "`packages/cli/src/commands/keepAlive.ts`",
      "`packages/core/src/keepAlive.ts`",
      "not `target`",
      "`qualification=experimental`",
      "`qualification=degraded`",
      "right after the `model=` line",
      "indented two spaces",
      "`qualificationStage`",
      "`running`, `pid`, `verdict` and `state`",
      "byte-identical",
      "`pending`",
      "`unknown`",
      "even when the status is read from another node",
      "keep-alive status: remote call to '<node>' failed: <message>",
      "exits 0 when the supervisor is running and 1 when it is stopped",
      "Unknown flag: <flag>",
      "signal only",
      "exact model pin",
      "ranked behind healthy",
    ]);
  });

  test("K3 the CLI source anchors hold", () => {
    const stageFlag = enclosingBody(cli, "function statusStageFlag(");
    expect(stageFlag).toContain("catalogQualificationStages(");
    expect(stageFlag).toContain('stage === "experimental" || stage === "degraded"');

    const printHuman = enclosingBody(cli, "function printStatusHuman(");
    expect(printHuman).toContain("qualification=${flag.qualificationStage}");
    expect(printHuman).toContain('k === "model"');

    const runStatus = enclosingBody(cli, "async function runStatus(");
    expect(runStatus).toContain("const flag = statusStageFlag(status);");
    expect(runStatus).toContain("{ ...status, ...flag }");

    expect(cli).toContain("keep-alive status: remote call to '");
    expect(cli).toContain("This is a signal only.");

    const workloadRuntime = readOrEmpty(join(REPO, "packages/core/src/workloadRuntime.ts"));
    expect(workloadRuntime).toContain("export function catalogQualificationStages(");
  });

  test("K4 every package path cited by the section exists", () => {
    const paths = citedPackagePaths(section());
    expect(new Set(paths)).toEqual(
      new Set([
        "packages/cli/src/commands/keepAlive.ts",
        "packages/core/src/keepAlive.ts",
        "packages/core/src/workloadRuntime.ts",
        "packages/cli/test/keep-alive-status-qualification.test.ts",
        "packages/cli/test/keep-alive-cli.test.ts",
      ]),
    );
    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
