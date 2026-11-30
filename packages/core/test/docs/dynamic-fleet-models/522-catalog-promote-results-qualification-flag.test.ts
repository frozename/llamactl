// Part of #522: qualification flags in catalog promote results
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { PresetOverride } from "../../../src/schemas.js";

import { flagPromotionStages } from "../../../src/presets.js";
import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Qualification flags in catalog promote results$/);

const cliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/catalog.ts"));
const mutationsSrc = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));
const sharedSrc = readOrEmpty(join(REPO, "packages/mcp/src/tools/shared.ts"));
const dispatchSrc = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

describe("#522 qualification flags in catalog promote results", () => {
  test("T1: section placement keeps the rollback section intact", () => {
    section();

    const h = doc.indexOf("### Qualification flags in catalog promote results");
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeGreaterThan(doc.indexOf("### Rolling back a promotion or a pulled candidate"));
    expect(h).toBeLessThan(doc.indexOf("## GLM-5.3-Flash z13 eval record"));
    expect(
      flat(sectionBody(/^### Rolling back a promotion or a pulled candidate/) ?? ""),
    ).toContain("`pruned promotion overrides for <rel>`");
  });

  test("T2: CLI successful promote prints the qualification third line", () => {
    const text = section();
    for (const needle of [
      "`Promoted <rel>`",
      "`profile=<profile> preset=<preset>`",
      "third line `qualification=degraded`",
      "`promotedStageLine` (`packages/cli/src/commands/catalog.ts`)",
      "`catalogQualificationStages` (`packages/core/src/workloadRuntime.ts`)",
      "`--node`",
      "no third line",
      "never changes resolution or the TSV row",
      "`llamactl catalog --help`",
      "one-line usage",
    ]) {
      expect(text, needle).toContain(needle);
    }

    const stageLine = enclosingBody(cliSrc, "function promotedStageLine(");
    expect(stageLine, "promotedStageLine signature").not.toBe("");
    expect(stageLine).toContain('if (!isLocalDispatch()) return "";');
    expect(stageLine).toContain("catalogQualificationStages(envMod.resolveEnv()).get(rel)");
    expect(stageLine).toContain("`qualification=${stage}\\n`");

    const run = enclosingBody(cliSrc, "async function runPromote(");
    expect(run, "runPromote signature").not.toBe("");
    const promotedWrite = run.indexOf("process.stdout.write(`Promoted ${rel}\\n`)");
    expect(promotedWrite).toBeGreaterThanOrEqual(0);
    expect(promotedWrite).toBeLessThan(run.indexOf("promotedStageLine(rel)"));
    expect(run).toContain(
      '"Usage: llamactl catalog promote <profile> <best|vision|balanced|fast> <rel-or-alias>\\n"',
    );
    expect(run).not.toContain("qualification=degraded");
    expect(flat(cliSrc)).toContain("a third line 'qualification=degraded' follows");
  });

  test("T3: MCP promote and promoteDelete flag result rows", () => {
    const text = section();
    for (const needle of [
      "`llamactl.catalog.promote` (`packages/mcp/src/tools/mutations.ts`)",
      "`withQualificationStage` (`packages/mcp/src/tools/shared.ts`)",
      "`prior` and `next`",
      "`refused`",
      "`flagPromotionStages` (`packages/core/src/presets.ts`)",
      "every remaining row",
      "`ok: false`",
      "`llamactl.catalog.promoteDelete`",
    ]) {
      expect(text, needle).toContain(needle);
    }

    const dryRunPayload = enclosingBody(mutationsSrc, "function promoteDryRunPayload(");
    expect(dryRunPayload, "promoteDryRunPayload signature").not.toBe("");
    expect(dryRunPayload).toContain("prior: prior ? withQualificationStage(prior, stages) : null");
    expect(dryRunPayload).toContain(
      "next: withQualificationStage({ profile, preset, rel }, stages)",
    );
    const previewSpread = dryRunPayload.indexOf("...preview,");
    expect(previewSpread).toBeGreaterThanOrEqual(0);
    expect(previewSpread).toBeLessThan(dryRunPayload.indexOf("refused,"));

    const wet = enclosingBody(mutationsSrc, "function promoteWet(");
    expect(wet, "promoteWet signature").not.toBe("");
    expect(wet).toContain("promotions: presets.flagPromotionStages(after, stages)");
    expect(wet).toContain("return toTextContent({ ok: false, error: message });");

    const promoteDelete = enclosingBody(mutationsSrc, "function registerCatalogPromoteDelete(");
    expect(promoteDelete, "registerCatalogPromoteDelete signature").not.toBe("");
    expect(promoteDelete).toContain(
      "prior: match ? withQualificationStage(match, promotionStages(resolved)) : null",
    );
    expect(promoteDelete).toContain(
      "promotions: presets.flagPromotionStages(after, promotionStages(resolved))",
    );

    expect(sharedSrc).toContain('stage === "experimental" || stage === "degraded"');
    expect(sharedSrc).toContain(": row;");
  });

  test("T4: core flags only experimental and degraded rows, in order", () => {
    const text = section();
    expect(text).toContain("byte-identical");
    expect(text).toContain("in file order");

    const rows: PresetOverride[] = [
      { profile: "balanced", preset: "fast", rel: "A/a.gguf", updated_at: "u1" },
      { profile: "balanced", preset: "best", rel: "B/b.gguf", updated_at: "u2" },
      { profile: "macbook-pro-48g", preset: "best", rel: "C/c.gguf", updated_at: "u3" },
    ];
    const stages = new Map([
      ["A/a.gguf", "degraded"],
      ["B/b.gguf", "experimental"],
      ["C/c.gguf", "candidate"],
    ]);

    const out = flagPromotionStages(rows, stages);
    expect(out.map((row) => row.rel)).toEqual(["A/a.gguf", "B/b.gguf", "C/c.gguf"]);

    const [first, second, third] = out;
    expect(first).toBeDefined();
    if (!first) return;
    expect(second).toBeDefined();
    if (!second) return;
    expect(third).toBeDefined();
    if (!third) return;
    const inputThird = rows[2];
    expect(inputThird).toBeDefined();
    if (!inputThird) return;

    expect(first.qualificationStage).toBe("degraded");
    expect(second.qualificationStage).toBe("experimental");
    expect("qualificationStage" in third).toBe(false);
    expect(JSON.stringify(third)).toBe(JSON.stringify(inputThird));
    expect(third).not.toBe(inputThird);
  });

  test("T5: Ops Chat promote payloads carry no qualification flag", () => {
    const text = section();
    for (const needle of [
      "(`packages/remote/src/ops-chat/dispatch.ts`)",
      "`promote` and `promoteDelete` procedures (`packages/remote/src/router.ts`)",
      "`wouldWrite`",
      "`wouldRemove`",
      "without `qualificationStage`",
      "MCP promotions section",
    ]) {
      expect(text, needle).toContain(needle);
    }
    expect(text).not.toContain("No other Ops Chat tool carries the flag");

    const promotionsSection = flat(
      sectionBody(/^### Qualification flags in the MCP promotions and bench history tools$/) ?? "",
    );
    expect(promotionsSection).toContain("No other Ops Chat tool carries the flag.");

    expect(dispatchSrc).toContain("{ dryRun: true, wouldWrite: payload }");
    expect(dispatchSrc).toContain("async (): Promise<unknown> => await caller.promote(payload)");
    expect(dispatchSrc).toContain("{ dryRun: true, wouldRemove: payload }");
    expect(dispatchSrc).toContain(
      "async (): Promise<unknown> => await caller.promoteDelete(payload)",
    );
  });

  test("T6: cited paths are backticked, pinned and present", () => {
    section();

    const raw = S ?? "";
    const citedMatches = [...raw.matchAll(/`(packages\/[^`]+)`/g)];
    expect((raw.match(/packages\//g) ?? []).length).toBe(citedMatches.length);

    const cited: string[] = [];
    for (const match of citedMatches) {
      const path = match[1];
      expect(path).toBeDefined();
      if (!path) return;
      cited.push(path);
    }

    const pinned = [
      "packages/cli/src/commands/catalog.ts",
      "packages/cli/test/catalog-promote-qualification.test.ts",
      "packages/core/src/presets.ts",
      "packages/core/src/workloadRuntime.ts",
      "packages/mcp/src/tools/mutations.ts",
      "packages/mcp/src/tools/shared.ts",
      "packages/mcp/test/catalog-promote-qualification-tool.test.ts",
      "packages/remote/src/ops-chat/dispatch.ts",
      "packages/remote/src/router.ts",
    ];
    expect([...new Set(cited)].sort()).toEqual(pinned);
    for (const path of pinned) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
