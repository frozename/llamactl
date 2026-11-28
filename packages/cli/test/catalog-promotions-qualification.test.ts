// Part of #518: catalog promotions flags experimental and degraded rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { mkdirSync, writeFileSync } from "../src/safe-fs.js";
import { makeTempRuntime, runCli } from "./helpers.js";

const UPDATED_AT = "2026-11-28T00:00:00+0000";
const ACME_REL = "Acme-GGUF/acme.gguf";
const X_REL = "X-GGUF/x.gguf";
const Y_REL = "Y-GGUF/y.gguf";

const acmeRow = `balanced\tfast\t${ACME_REL}\t${UPDATED_AT}`;
const xRow = `balanced\tfast\t${X_REL}\t${UPDATED_AT}`;
const yRow = `macbook-pro-48g\tbest\t${Y_REL}\t${UPDATED_AT}`;

describe("#518 catalog promotions qualification flags", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  beforeEach(() => {
    temp = makeTempRuntime();
  });

  afterEach(() => {
    temp.cleanup();
  });

  function seedPromotions(rows: readonly string[]): void {
    mkdirSync(temp.runtimeDir, { recursive: true });
    const body = rows.length === 0 ? "" : `${rows.join("\n")}\n`;
    writeFileSync(temp.env["LOCAL_AI_PRESET_OVERRIDES_FILE"]!, body, "utf8");
  }

  function pinStage(rel: string, stage: string): void {
    const pin = runCli(["qualification", "pin", rel, stage, "--reason", "t"], temp.env);
    expect(pin.code).toBe(0);
  }

  function promotionsLines(): { code: number; lines: string[]; stdout: string } {
    const promotions = runCli(["catalog", "promotions"], temp.env);
    return {
      code: promotions.code,
      lines: promotions.stdout.trimEnd().split("\n"),
      stdout: promotions.stdout,
    };
  }

  test("a promotion whose rel is pinned experimental ends with qualification=experimental", () => {
    seedPromotions([acmeRow]);
    pinStage(ACME_REL, "experimental");

    const promotions = promotionsLines();
    expect(promotions.code).toBe(0);
    expect(promotions.lines).toEqual([
      `profile=balanced preset=fast model=${ACME_REL} updated_at=${UPDATED_AT} qualification=experimental`,
    ]);
  });

  test("a promotion whose rel is pinned degraded ends with qualification=degraded", () => {
    seedPromotions([acmeRow]);
    pinStage(ACME_REL, "degraded");

    const promotions = promotionsLines();
    expect(promotions.code).toBe(0);
    expect(promotions.lines).toEqual([
      `profile=balanced preset=fast model=${ACME_REL} updated_at=${UPDATED_AT} qualification=degraded`,
    ]);
  });

  test("only the flagged row of several gets the suffix", () => {
    seedPromotions([xRow, yRow]);
    pinStage(X_REL, "experimental");

    const promotions = promotionsLines();
    expect(promotions.code).toBe(0);
    expect(promotions.lines).toHaveLength(2);
    const xLine = promotions.lines.find((line) => line.includes(`model=${X_REL}`));
    const yLine = promotions.lines.find((line) => line.includes(`model=${Y_REL}`));
    expect(xLine).toBe(
      `profile=balanced preset=fast model=${X_REL} updated_at=${UPDATED_AT} qualification=experimental`,
    );
    expect(yLine).toBe(
      `profile=macbook-pro-48g preset=best model=${Y_REL} updated_at=${UPDATED_AT}`,
    );
    expect(yLine).not.toContain("qualification=");
  });

  test("help documents the qualification suffix", () => {
    const help = runCli(["catalog", "promotions", "--help"], temp.env);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("qualification=experimental");
    expect(help.stdout).toContain("qualification=degraded");
  });

  test("a validated pin keeps the unprefixed promotion shape", () => {
    seedPromotions([acmeRow]);
    pinStage(ACME_REL, "validated");

    const promotions = promotionsLines();
    expect(promotions.code).toBe(0);
    expect(promotions.lines).toEqual([
      `profile=balanced preset=fast model=${ACME_REL} updated_at=${UPDATED_AT}`,
    ]);
    expect(promotions.stdout).not.toContain("qualification=");
  });

  test("the empty file still prints no preset promotions recorded", () => {
    seedPromotions([]);

    const promotions = runCli(["catalog", "promotions"], temp.env);
    expect(promotions.code).not.toBe(0);
    expect(promotions.stdout).toContain("No preset promotions recorded");
  });
});
