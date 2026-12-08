// #521: collectEvalProvenance ctx accepts only a positive safe integer.
import { describe, expect, test } from "bun:test";

import { collectEvalProvenance } from "../../src/perf/provenance.js";

type ProvenanceInput = Parameters<typeof collectEvalProvenance>[0];
type ProvenanceReaders = Parameters<typeof collectEvalProvenance>[1];

const READERS: ProvenanceReaders = {
  sha256File: (): string => "a".repeat(64),
  engineVersion: (): { version: string; commit: string } => ({
    version: "1",
    commit: "abcdef1",
  }),
  hostname: (): string => "h",
};

const BASE_INPUT: ProvenanceInput = {
  engine: "gufo",
  binary_path: "/opt/gufo/bin/gufo",
  gguf_path: "/models/m.gguf",
  quant: "Q4_K_M",
  flags: [],
};

function inputWithCtx(ctx: number | null, reasons?: ProvenanceInput["reasons"]): ProvenanceInput {
  return {
    ...BASE_INPUT,
    ctx,
    ...(reasons !== undefined ? { reasons } : {}),
  };
}

function invalidCtxReason(ctx: number): string {
  return `context size ${String(ctx)} is not a positive safe integer`;
}

async function expectInvalidCtx(input: ProvenanceInput, ctx: number): Promise<void> {
  const p = await collectEvalProvenance(input, READERS);
  expect(p.ctx).toBeNull();
  expect(p.unavailable.ctx).toBe(invalidCtxReason(ctx));
}

describe("collectEvalProvenance safe-integer ctx (#521)", () => {
  test("R1: ctx 2^53 is unavailable with the safe-integer reason", async () => {
    const ctx = 2 ** 53;
    await expectInvalidCtx(inputWithCtx(ctx), ctx);
  });

  test("R2: ctx 1e20 is unavailable with the safe-integer reason", async () => {
    const ctx = 1e20;
    await expectInvalidCtx(inputWithCtx(ctx), ctx);
  });

  test("R3: fractional ctx is unavailable with the safe-integer reason", async () => {
    const ctx = 1.5;
    await expectInvalidCtx(inputWithCtx(ctx), ctx);
  });

  test("R4: zero ctx is unavailable with the safe-integer reason", async () => {
    const ctx = 0;
    await expectInvalidCtx(inputWithCtx(ctx), ctx);
  });

  test("R5: negative ctx is unavailable with the safe-integer reason", async () => {
    const ctx = -1;
    await expectInvalidCtx(inputWithCtx(ctx), ctx);
  });

  test("R6: NaN ctx is unavailable with the safe-integer reason", async () => {
    const ctx = Number.NaN;
    await expectInvalidCtx(inputWithCtx(ctx), ctx);
  });

  test("R7: a supplied invalid ctx beats a caller reason", async () => {
    const ctx = 0;
    await expectInvalidCtx(inputWithCtx(ctx, { ctx: "caller reason" }), ctx);
  });

  test("G1: Number.MAX_SAFE_INTEGER is recorded as-is", async () => {
    const p = await collectEvalProvenance(inputWithCtx(Number.MAX_SAFE_INTEGER), READERS);
    expect(p.ctx).toBe(Number.MAX_SAFE_INTEGER);
    expect(p.unavailable.ctx).toBeUndefined();
  });

  test("G2: omitted ctx keeps the no-positive-integer reason", async () => {
    const p = await collectEvalProvenance({ ...BASE_INPUT }, READERS);
    expect(p.ctx).toBeNull();
    expect(p.unavailable.ctx).toBe("no positive integer context size supplied");
  });

  test("G3: null ctx keeps a caller reason", async () => {
    const p = await collectEvalProvenance(inputWithCtx(null, { ctx: "caller reason" }), READERS);
    expect(p.ctx).toBeNull();
    expect(p.unavailable.ctx).toBe("caller reason");
  });
});
