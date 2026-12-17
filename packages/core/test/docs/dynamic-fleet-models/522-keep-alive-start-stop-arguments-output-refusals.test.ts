// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Arguments, output and refusals of keep-alive start and stop$/) ?? "",
);

const keepAliveSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/keepAlive.ts"));
const workloadResolveSrc = readOrEmpty(
  join(REPO, "packages/cli/src/commands/_workload-resolve.ts"),
);
const coreKeepAliveSrc = readOrEmpty(join(REPO, "packages/core/src/keepAlive.ts"));
const dynamicResidency = readOrEmpty(join(REPO, "docs/dynamic-residency.md"));

describe("#522 keep-alive start and stop arguments, output and refusals", () => {
  test("K1: section placement follows residency lifecycle states", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    const headingAt = doc.indexOf(
      "### Arguments, output and refusals of keep-alive start and stop",
    );
    const lifecycleAt = doc.indexOf("### Residency lifecycle states");
    const qualificationAt = doc.indexOf("## Qualification and promotion");
    const failedRow = "| `failed`      | `downloaded`, `unavailable`      | no        |";
    const failedRowAt = doc.indexOf(failedRow);

    expect(headingAt, "section heading").toBeGreaterThanOrEqual(0);
    expect(lifecycleAt, "residency lifecycle heading").toBeGreaterThanOrEqual(0);
    expect(qualificationAt, "qualification heading").toBeGreaterThanOrEqual(0);
    expect(failedRowAt, "failed lifecycle row").toBeGreaterThanOrEqual(0);
    expect(headingAt, "section after lifecycle states").toBeGreaterThan(lifecycleAt);
    expect(headingAt, "section before qualification").toBeLessThan(qualificationAt);
    expect(failedRowAt, "failed row before section").toBeLessThan(headingAt);
  });

  test("K2: exact operator-facing fragments are documented without status output", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    for (const fragment of [
      "Part of #522.",
      "`llamactl keep-alive start <target> [--json]`",
      "`llamactl keep-alive stop [--name <workload>] [--grace=<s>] [--json]`",
      "`<target>` defaults to `current`",
      "`Unknown flag: <arg>`",
      "`Unknown keep-alive subcommand: <subcommand>`",
      "`keep-alive started pid=<pid> target=<target> log=<log>`",
      "`keep-alive started pid=<pid> target=<target> (remote)`",
      "`keep-alive supervisor did not register a PID within 2s`",
      "`keep-alive already running (pid=<pid>)`",
      "`pid identity unknown for recorded keep-alive pid <pid> — refusing to start a duplicate`",
      "`keep-alive PID record is unreadable — refusing to start a duplicate`",
      "`keep-alive start: residency lifecycle refused <id> downloaded -> loading: ExclusiveGroupOccupied: exclusive group <group> is held by <member> in state <state>`",
      "`keep-alive start: remote call to '<node>' failed: <message>`",
      "`keep-alive failed to start`",
      "`keep-alive stop: --name requires a value`",
      "`keep-alive stop: --grace must be between 1 and 60`",
      "`keep-alive stop: no live workloads; pass --name <workload>`",
      "`keep-alive stop: node <node> refused to stop <workload> (<reason>: <ids>); nothing was stopped`",
      "`keep-alive stop: node <node> could not confirm that <workload> stopped`",
      "`stopped pid=<pid|none>`",
      "` (SIGTERM)`",
      "`LeasesActive`, `DrainInProgress`, `SessionsActive` or `SessionsUnknown`",
      "[dynamic-residency.md](dynamic-residency.md#session-affinity)",
    ]) {
      expect(section, fragment.slice(0, 80)).toContain(fragment);
    }

    expect(/\.ts:\d/.test(section), "no file:line citations").toBe(false);
    expect(section, "qualification stage belongs to the status slice").not.toContain(
      "`qualification=<stage>`",
    );
    expect(section, "status usage belongs to #1463").not.toMatch(
      /`(?:llamactl )?keep-alive status(?:\s|`)/,
    );
  });

  test("K3: source anchors keep the documented output and refusals wired", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    for (const needle of [
      "keep-alive supervisor did not register a PID within 2s",
      "keep-alive already running (pid=",
      "refusing to start a duplicate",
      "keep-alive stop: --name requires a value",
      "const MAX_GRACE_SECONDS = 60;",
      "could not confirm that",
      "refused to stop",
      "nothing was stopped",
      "stopped pid=",
      "(SIGTERM)",
      "Unknown keep-alive subcommand: ",
      "keep-alive failed to start",
      "(remote)",
      "Cannot determine bin path for supervisor",
      '?? "current"',
      "return sub ? 0 : 1;",
    ]) {
      expect(keepAliveSrc, needle).toContain(needle);
    }

    expect(workloadResolveSrc, "no live workloads").toContain(
      "no live workloads; pass --name <workload>",
    );
    expect(workloadResolveSrc, "no workloads assigned to node").toContain(
      "no workloads assigned to node",
    );
    expect(coreKeepAliveSrc, "stopKeepAlive export").toContain(
      "export async function stopKeepAlive",
    );
    expect(dynamicResidency, "session affinity heading").toContain("### Session affinity");
  });

  test("K4: cited repository paths are exact and exist", () => {
    expect(section.length, "section present").toBeGreaterThan(0);

    const expected = [
      "packages/cli/src/commands/keepAlive.ts",
      "packages/cli/src/commands/_workload-resolve.ts",
      "packages/core/src/keepAlive.ts",
      "packages/remote/src/router.ts",
    ];
    const cited = [...section.matchAll(/`((?:packages|docs)\/[^`]+)`/g)]
      .map((match) => match[1])
      .filter((path): path is string => path !== undefined);

    expect([...new Set(cited)].sort()).toEqual([...expected].sort());
    for (const path of expected) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
