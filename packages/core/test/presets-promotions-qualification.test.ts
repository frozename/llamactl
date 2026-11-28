// Part of #518: catalog promotions flags experimental and degraded rels
import { describe, expect, test } from "bun:test";

import { formatPromotionsList } from "../src/presets.js";

const rowA = {
  profile: "balanced",
  preset: "fast",
  rel: "A/a.gguf",
  updated_at: "u",
} as const;

const rowB = {
  profile: "balanced",
  preset: "fast",
  rel: "B/b.gguf",
  updated_at: "u",
} as const;

const rowC = {
  profile: "balanced",
  preset: "fast",
  rel: "C/c.gguf",
  updated_at: "u",
} as const;

describe("#518 formatPromotionsList qualification flags", () => {
  test("experimental stage appends qualification=experimental", () => {
    expect(formatPromotionsList([rowA], new Map([[rowA.rel, "experimental"]]))).toBe(
      "profile=balanced preset=fast model=A/a.gguf updated_at=u qualification=experimental",
    );
  });

  test("degraded stage appends qualification=degraded", () => {
    expect(formatPromotionsList([rowA], new Map([[rowA.rel, "degraded"]]))).toBe(
      "profile=balanced preset=fast model=A/a.gguf updated_at=u qualification=degraded",
    );
  });

  test("mixed rows flag only experimental and degraded, in row order", () => {
    const out = formatPromotionsList(
      [rowA, rowB, rowC],
      new Map([
        [rowA.rel, "experimental"],
        [rowB.rel, "validated"],
        [rowC.rel, "degraded"],
      ]),
    );
    const lines = out.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      "profile=balanced preset=fast model=A/a.gguf updated_at=u qualification=experimental",
    );
    expect(lines[1]).toBe("profile=balanced preset=fast model=B/b.gguf updated_at=u");
    expect(lines[2]).toBe(
      "profile=balanced preset=fast model=C/c.gguf updated_at=u qualification=degraded",
    );
  });

  test("candidate, validated, production, and unmapped rels keep the no-map output", () => {
    const rows = [rowA];
    const withoutStages = formatPromotionsList(rows);
    for (const stage of ["candidate", "validated", "production"]) {
      expect(formatPromotionsList(rows, new Map([[rowA.rel, stage]]))).toBe(withoutStages);
    }
    expect(formatPromotionsList(rows, new Map([["Z/z.gguf", "experimental"]]))).toBe(withoutStages);
  });

  test("omitting the stage map stays byte-identical", () => {
    expect(formatPromotionsList([rowC])).toBe(
      "profile=balanced preset=fast model=C/c.gguf updated_at=u",
    );
  });
});
