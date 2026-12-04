import { describe, expect, test } from "bun:test";

import {
  FLEET_EFFORT_INPUTS,
  MINICPM5_TABLE,
  normaliseEffort,
  QWEN4_TABLE,
  REASONING_TABLES,
  resolveEffectiveEffort,
} from "../../src/reasoning/effort.js";

const QWEN4_ALLOWED = ["high", "low", "max", "medium", "minimal", "none", "off", "xhigh"];
const MINICPM5_ALLOWED = ["high", "low", "max", "medium", "minimal", "none", "xhigh"];

describe("reasoning effort tables", () => {
  test("exposes the fleet input vocabulary in operator order", () => {
    expect(FLEET_EFFORT_INPUTS).toStrictEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  test("pins the Qwen4 table", () => {
    expect(QWEN4_TABLE).toStrictEqual({
      id: "qwen4",
      native: ["off", "low", "high", "xhigh"],
      default: "high",
      fleetMap: {
        none: "off",
        minimal: "off",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "xhigh",
        max: "xhigh",
      },
      thinkingOff: "off",
    });
  });

  test("pins the MiniCPM5 table", () => {
    expect(MINICPM5_TABLE).toStrictEqual({
      id: "minicpm5",
      native: ["none", "high"],
      default: "high",
      fleetMap: {
        none: "none",
        minimal: "none",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "high",
        max: "high",
      },
      thinkingOff: "none",
    });
  });

  test("registers tables by id", () => {
    expect(REASONING_TABLES.qwen4).toBe(QWEN4_TABLE);
    expect(REASONING_TABLES.minicpm5).toBe(MINICPM5_TABLE);
  });
});

describe("normaliseEffort", () => {
  test.each([
    ["medium", "high"],
    ["none", "off"],
    ["minimal", "off"],
    ["max", "xhigh"],
  ])("maps Qwen4 fleet effort %s to %s", (value: string, native: string) => {
    expect(normaliseEffort(QWEN4_TABLE, value)).toStrictEqual({ native });
  });

  test("passes Qwen4 native off through unchanged", () => {
    expect(normaliseEffort(QWEN4_TABLE, "off")).toStrictEqual({ native: "off" });
  });

  test.each([["bogus"], ["Medium"]])(
    "refuses unsupported or non-lowercase Qwen4 effort %s",
    (value: string) => {
      expect(normaliseEffort(QWEN4_TABLE, value)).toStrictEqual({
        refusal: "unsupported-reasoning-effort",
        allowed: QWEN4_ALLOWED,
      });
    },
  );

  test.each([
    ["low", "high"],
    ["minimal", "none"],
  ])("maps MiniCPM5 fleet effort %s to %s", (value: string, native: string) => {
    expect(normaliseEffort(MINICPM5_TABLE, value)).toStrictEqual({ native });
  });

  test("refuses a MiniCPM5 effort outside its accepted inputs", () => {
    expect(normaliseEffort(MINICPM5_TABLE, "off")).toStrictEqual({
      refusal: "unsupported-reasoning-effort",
      allowed: MINICPM5_ALLOWED,
    });
  });
});

describe("resolveEffectiveEffort precedence", () => {
  test("forced effort beats kwargs effort and keeps the overridden client value", () => {
    expect(
      resolveEffectiveEffort(
        { forced: "medium", kwargsEffort: "xhigh", enableThinking: false },
        QWEN4_TABLE,
      ),
    ).toStrictEqual({ native: "high", source: "forced", clientValue: "xhigh" });
  });

  test("kwargs effort beats top-level effort", () => {
    expect(
      resolveEffectiveEffort({ kwargsEffort: "medium", topLevelEffort: "low" }, QWEN4_TABLE),
    ).toStrictEqual({ native: "high", source: "kwargs", clientValue: "medium" });
  });

  test("top-level effort beats translated effort", () => {
    expect(
      resolveEffectiveEffort({ topLevelEffort: "low", translatedEffort: "xhigh" }, QWEN4_TABLE),
    ).toStrictEqual({ native: "low", source: "top-level", clientValue: "low" });
  });

  test("translated effort beats enable_thinking", () => {
    expect(
      resolveEffectiveEffort(
        { translatedEffort: "low", enableThinking: true, profileDefault: "xhigh" },
        QWEN4_TABLE,
      ),
    ).toStrictEqual({ native: "low", source: "translated", clientValue: "low" });
  });

  test("enable_thinking false beats the profile default", () => {
    expect(
      resolveEffectiveEffort({ enableThinking: false, profileDefault: "xhigh" }, QWEN4_TABLE),
    ).toStrictEqual({ native: "off", source: "enable-thinking" });
  });

  test("enable_thinking true selects the table default before the profile default", () => {
    expect(
      resolveEffectiveEffort({ enableThinking: true, profileDefault: "low" }, QWEN4_TABLE),
    ).toStrictEqual({ native: "high", source: "enable-thinking" });
  });

  test("profile default beats the table default and is normalised", () => {
    expect(resolveEffectiveEffort({ profileDefault: "minimal" }, QWEN4_TABLE)).toStrictEqual({
      native: "off",
      source: "profile-default",
    });
  });

  test("falls back to the table default", () => {
    expect(resolveEffectiveEffort({}, QWEN4_TABLE)).toStrictEqual({
      native: "high",
      source: "table-default",
    });
  });
});

describe("resolveEffectiveEffort conflicts and refusals", () => {
  test("refuses non-off effort with enable_thinking false", () => {
    expect(
      resolveEffectiveEffort({ topLevelEffort: "high", enableThinking: false }, QWEN4_TABLE),
    ).toStrictEqual({ refusal: "conflicting-reasoning-controls" });
  });

  test("refuses native off effort with enable_thinking true", () => {
    expect(
      resolveEffectiveEffort({ topLevelEffort: "off", enableThinking: true }, QWEN4_TABLE),
    ).toStrictEqual({ refusal: "conflicting-reasoning-controls" });
  });

  test("refuses fleet none effort with enable_thinking true after normalisation", () => {
    expect(
      resolveEffectiveEffort({ topLevelEffort: "none", enableThinking: true }, QWEN4_TABLE),
    ).toStrictEqual({ refusal: "conflicting-reasoning-controls" });
  });

  test("forced effort suppresses conflicting client controls", () => {
    expect(
      resolveEffectiveEffort(
        { forced: "off", topLevelEffort: "high", enableThinking: false },
        QWEN4_TABLE,
      ),
    ).toStrictEqual({ native: "off", source: "forced", clientValue: "high" });
  });

  test("propagates unsupported effort refusals from resolution inputs", () => {
    expect(resolveEffectiveEffort({ profileDefault: "bogus" }, QWEN4_TABLE)).toStrictEqual({
      refusal: "unsupported-reasoning-effort",
      allowed: QWEN4_ALLOWED,
    });
  });
});
