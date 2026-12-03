// Part of #522: MCP promotions.list and bench.history qualification flag
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { PresetOverride } from "../../../src/schemas.js";

import { flagPromotionStages } from "../../../src/presets.js";
import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(
  sectionBody(/^### Qualification flags in the MCP promotions and bench history tools/) ?? "",
);

const readsSrc = readOrEmpty(join(REPO, "packages/mcp/src/tools/reads.ts"));
const operatorSrc = readOrEmpty(join(REPO, "packages/mcp/src/tools/operator.ts"));
const dispatchSrc = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
const presetsSrc = readOrEmpty(join(REPO, "packages/core/src/presets.ts"));

function sliceBetween(src: string, start: string, end: string): string {
  const startAt = src.indexOf(start);
  if (startAt === -1) return "";
  const endAt = src.indexOf(end, startAt + start.length);
  return src.slice(startAt, endAt === -1 ? src.length : endAt);
}

describe("#522 MCP promotions.list and bench.history qualification flag", () => {
  test("T1: promotions.list flags experimental and degraded rows", () => {
    for (const n of [
      "`llamactl.promotions.list`",
      "`packages/mcp/src/tools/reads.ts`",
      "`flagPromotionStages`",
      "`packages/core/src/presets.ts`",
      "`catalogQualificationStages`",
      "`packages/core/src/workloadRuntime.ts`",
      "`qualificationStage`",
      "file order",
      "no extra key",
      "`skippedExperimental`",
    ])
      expect(S, n).toContain(n);

    expect(readsSrc).toContain('"llamactl.promotions.list"');
    expect(readsSrc).toContain(
      "presets.flagPromotionStages(rows, workloadRuntime.catalogQualificationStages(resolved))",
    );
    const body = enclosingBody(presetsSrc, "export function flagPromotionStages(");
    expect(body).toContain('stage === "experimental" || stage === "degraded"');

    const A = "A";
    const B = "B";
    const C = "C";
    const D = "D";
    const rows: PresetOverride[] = [A, B, C, D].map((rel) => ({
      profile: "balanced",
      preset: "fast",
      rel,
      updated_at: "2026-11-29T00:00:00+0000",
    }));

    const flagged = flagPromotionStages(
      rows,
      new Map([
        [A, "experimental"],
        [B, "degraded"],
        [C, "validated"],
      ]),
    );

    expect(flagged.map((row) => row.rel)).toEqual([A, B, C, D]);
    expect(flagged[0]?.qualificationStage).toBe("experimental");
    expect(flagged[1]?.qualificationStage).toBe("degraded");
    expect("qualificationStage" in flagged[2]!).toBe(false);
    expect("qualificationStage" in flagged[3]!).toBe(false);
    for (const [i, inputRow] of rows.entries()) {
      const outputRow = flagged[i]!;
      expect(outputRow).not.toBe(inputRow);
      const withoutStage = { ...outputRow };
      delete withoutStage.qualificationStage;
      expect(withoutStage).toEqual(inputRow);
    }
  });

  test("T2: bench.history returns current rows only and flags them", () => {
    for (const n of [
      "`llamactl.bench.history`",
      "`packages/mcp/src/tools/operator.ts`",
      "`count`",
      "`total`",
      "`legacyCount`",
      "newest",
      "default 50",
      "500",
      "never returned",
      "not the stage at record time",
    ])
      expect(S, n).toContain(n);

    expect(operatorSrc).toContain('"llamactl.bench.history"');
    expect(operatorSrc).toContain("workloadRuntime.catalogQualificationStages(resolved)");
    expect(operatorSrc).toContain('stage === "experimental" || stage === "degraded"');
    expect(operatorSrc).toContain("legacyCount: rows.legacy.length");
    expect(operatorSrc).toContain("sorted.slice(0, limit)");
    expect(operatorSrc).not.toContain("rows.legacy.map");
  });

  test("T3: Ops Chat tools of the same name carry the flag too", () => {
    for (const n of [
      "Ops Chat",
      "`packages/remote/src/ops-chat/dispatch.ts`",
      "`llamactl.promotions.list` and\n`llamactl.bench.history`, carry the flag too",
      "`promotions`",
      "`benchHistory`",
      "`packages/remote/src/router.ts`",
      "`flagPromotionStages`",
      "`catalogQualificationStages`",
      '`kind: "legacy"`',
      "oldest first",
      "a legacy row is flagged",
      "Ops Chat `llamactl.catalog.promote` and `llamactl.catalog.promoteDelete` flag their result rows too",
      "`packages/remote/test/ops-chat-qualification-stage.test.ts`",
    ])
      expect(S, n).toContain(flat(n));
    expect(S).not.toContain("do not carry the flag");
    expect(S).not.toContain("No other Ops Chat tool carries the flag");

    const dispatch = flat(dispatchSrc);
    const promotionsCase = sliceBetween(
      dispatch,
      'case "llamactl.promotions.list":',
      'case "llamactl.workload.list":',
    );
    expect(promotionsCase).toContain(
      flat(
        "return presets.flagPromotionStages(\n        await caller.promotions(),\n        workloadRuntime.catalogQualificationStages(envMod.resolveEnv()),\n      );",
      ),
    );
    expect(promotionsCase).not.toContain("return await caller.promotions();");

    const benchCase = sliceBetween(
      dispatch,
      'case "llamactl.bench.history":',
      'case "llamactl.cost.snapshot":',
    );
    expect(benchCase).toContain(
      "const rows = await caller.benchHistory(buildBenchHistoryInput(args));",
    );
    expect(benchCase).toContain(
      "const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());",
    );
    expect(benchCase).toContain(
      "return rows.map((row) => ({ ...row, ...stageFlag(stages, row.rel) }));",
    );
    expect(benchCase).not.toContain("return await caller.benchHistory(");

    const stageFlagBody = enclosingBody(dispatchSrc, "function stageFlag(");
    expect(stageFlagBody).toContain('stage === "experimental" || stage === "degraded"');
    expect(stageFlagBody).toContain("return { qualificationStage: stage };");

    const promotions = sliceBetween(
      routerSrc,
      "promotions: t.procedure.query(",
      "promote: t.procedure",
    );
    expect(promotions).toContain(
      "presets.readPresetOverrides(resolved.LOCAL_AI_PRESET_OVERRIDES_FILE)",
    );
    expect(promotions).not.toContain("flagPromotionStages");

    const benchHistory = sliceBetween(routerSrc, "benchHistory: t.procedure", "benchVisionRows:");
    expect(benchHistory).toContain('kind: "legacy" as const');
    expect(benchHistory).toContain("filtered.slice(-limit)");
    expect(benchHistory).not.toContain("catalogQualificationStages");
    expect(benchHistory).not.toContain("qualificationStage");
  });

  test("T4: cited paths exist and coverage tests are named", () => {
    for (const n of [
      "`packages/mcp/test/promotions-list-qualification-tool.test.ts`",
      "`packages/mcp/test/bench-history-qualification-tool.test.ts`",
    ])
      expect(S, n).toContain(n);

    const paths = [...S.matchAll(/`(packages\/[^`]+\.ts)`/g)]
      .map((match) => match[1])
      .filter((path): path is string => path !== undefined);
    expect(paths.length).toBeGreaterThanOrEqual(7);
    for (const path of paths) {
      expect(readOrEmpty(join(REPO, path)), path).not.toBe("");
    }
  });
});
