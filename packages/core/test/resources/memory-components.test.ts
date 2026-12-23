import { describe, expect, test } from "bun:test";

import * as componentsNs from "../../src/resources/components.js";

type Component<T> = componentsNs.Component<T>;
type KnownProvenance = Exclude<componentsNs.Provenance, "unknown">;
type MemoryComponentsV1 = componentsNs.MemoryComponentsV1;

const {
  componentsFromKvEnvelope,
  estimateResidentBytes,
  kvTypeBytesPerElement,
  KV_TYPE_BYTES_PER_ELEMENT,
} = componentsNs;

function known<T>(value: T, provenance: KnownProvenance = "declared"): Component<T> {
  return { known: true, value, provenance };
}

function unknown<T>(reason = "unmeasured"): Component<T> {
  return { known: false, provenance: "unknown", reason };
}

function componentFixture(overrides: Partial<MemoryComponentsV1> = {}): MemoryComponentsV1 {
  return {
    schemaVersion: 1,
    weights: known(1000),
    expertResidency: known({ totalBytes: 400, residentFraction: 0.5 }),
    embeddingTable: known({ bytes: 300, placement: "resident" }),
    draftWeights: known(40),
    visionEncoder: known(0),
    npuWorkspace: known(60),
    staticOverhead: known(70),
    attentionKv: known({ f16: 2, q8_0: 1 }),
    sparseIndex: known(3),
    recurrentState: known(5),
    speculativeState: known(7),
    prefixCache: known({ budgetBytes: 80 }),
    perSequenceOverhead: known(11),
    generationHeadroom: known(90),
    allocation: { kind: "static-per-session", sessions: 1, ctxPerSession: 1024 },
    ...overrides,
  };
}

interface EstimateShape {
  ctxPerSequence: number;
  sequences: number;
  kvType: string;
}

function estimateShape(overrides: Partial<EstimateShape> = {}): EstimateShape {
  return { ctxPerSequence: 1024, sequences: 1, kvType: "f16", ...overrides };
}

describe("kvTypeBytesPerElement", () => {
  test("uses the ggml block-layout byte table", () => {
    expect(KV_TYPE_BYTES_PER_ELEMENT.q8_0).toBe(34 / 32);
    expect(KV_TYPE_BYTES_PER_ELEMENT.f16).toBe(2);
    expect(kvTypeBytesPerElement("q8_0")).toEqual({
      known: true,
      value: 34 / 32,
      provenance: "declared",
    });
    expect(kvTypeBytesPerElement("f16")).toEqual({
      known: true,
      value: 2,
      provenance: "declared",
    });
  });

  test("returns kvType-not-in-table for unmodelled encodings", () => {
    expect(kvTypeBytesPerElement("turboquant")).toEqual({
      known: false,
      provenance: "unknown",
      reason: "kvType-not-in-table",
    });
  });
});

describe("estimateResidentBytes", () => {
  test("a fully known fixture yields the exact hand-computed byte sum", () => {
    const result = estimateResidentBytes(componentFixture(), estimateShape());

    expect(result).toEqual({
      known: true,
      bytes: 6983,
      breakdown: [
        { component: "weights", bytes: 1000 },
        { component: "expertResidency", bytes: 200 },
        { component: "embeddingTable", bytes: 300 },
        { component: "draftWeights", bytes: 40 },
        { component: "visionEncoder", bytes: 0 },
        { component: "npuWorkspace", bytes: 60 },
        { component: "staticOverhead", bytes: 70 },
        { component: "attentionKv", bytes: 2048 },
        { component: "sparseIndex", bytes: 3072 },
        { component: "recurrentState", bytes: 5 },
        { component: "speculativeState", bytes: 7 },
        { component: "prefixCache", bytes: 80 },
        { component: "perSequenceOverhead", bytes: 11 },
        { component: "generationHeadroom", bytes: 90 },
      ],
    });
  });

  test("unknown recurrentState refuses the estimate without a numeric bytes field", () => {
    const result = estimateResidentBytes(
      componentFixture({ recurrentState: unknown("unmeasured") }),
      estimateShape(),
    );

    expect(result).toEqual({
      known: false,
      reason: "missing-components",
      missing: ["recurrentState"],
    });
    expect("bytes" in result).toBe(false);
  });

  test("unknown npuWorkspace is missing rather than treated as zero", () => {
    const result = estimateResidentBytes(
      componentFixture({ npuWorkspace: unknown("npu-path-unmeasured") }),
      estimateShape(),
    );

    expect(result).toMatchObject({ known: false, reason: "missing-components" });
    if (!result.known && result.reason === "missing-components") {
      expect(result.missing).toContain("npuWorkspace");
    }
  });

  test("known zero npuWorkspace is listed as a zero-byte breakdown row", () => {
    const result = estimateResidentBytes(
      componentFixture({ npuWorkspace: known(0) }),
      estimateShape(),
    );

    expect(result.known).toBe(true);
    if (result.known) {
      expect(result.bytes).toBe(6923);
      expect(result.breakdown).toContainEqual({ component: "npuWorkspace", bytes: 0 });
    }
  });

  test("a missing attentionKv entry for the requested type is unknown", () => {
    const result = estimateResidentBytes(
      componentFixture({ attentionKv: known({ q8_0: 1 }) }),
      estimateShape(),
    );

    expect(result).toEqual({
      known: false,
      reason: "missing-components",
      missing: ["attentionKv"],
    });
  });

  test("additive attention entries count without summing alternative base types", () => {
    const result = estimateResidentBytes(
      componentFixture({ attentionKv: known({ f16: 2, q8_0: 100, "mtp:f16": 3 }) }),
      estimateShape(),
    );

    expect(result.known).toBe(true);
    if (result.known) {
      expect(result.breakdown).toContainEqual({ component: "attentionKv", bytes: 5120 });
    }
  });

  test("only the resident fraction of expert bytes counts; streamed experts count as zero", () => {
    for (const [residentFraction, expertBytes, total] of [
      [0, 0, 6783],
      [0.25, 100, 6883],
      [1, 400, 7183],
    ] as const) {
      const result = estimateResidentBytes(
        componentFixture({ expertResidency: known({ totalBytes: 400, residentFraction }) }),
        estimateShape(),
      );

      expect(result.known).toBe(true);
      if (result.known) {
        expect(result.bytes).toBe(total);
        expect(result.breakdown).toContainEqual({
          component: "expertResidency",
          bytes: expertBytes,
        });
      }
    }
  });

  test("an expert residentFraction outside [0, 1] refuses the estimate", () => {
    for (const residentFraction of [-0.1, 1.5, Number.NaN]) {
      const result = estimateResidentBytes(
        componentFixture({ expertResidency: known({ totalBytes: 400, residentFraction }) }),
        estimateShape(),
      );

      expect(result).toEqual({
        known: false,
        reason: "missing-components",
        missing: ["expertResidency"],
      });
    }
  });

  test("ssd-offloaded embedding bytes do not count as resident", () => {
    const result = estimateResidentBytes(
      componentFixture({
        embeddingTable: known({ bytes: 300, placement: "ssd-offloaded" }),
      }),
      estimateShape(),
    );

    expect(result.known).toBe(true);
    if (result.known) {
      expect(result.bytes).toBe(6683);
      expect(result.breakdown).toContainEqual({ component: "embeddingTable", bytes: 0 });
    }
  });
});

describe("estimateResidentBytes shape validation", () => {
  test("a non-count shape is refused as invalid-shape, not as missing components", () => {
    for (const [overrides, invalid] of [
      [{ ctxPerSequence: -1 }, ["ctxPerSequence"]],
      [{ ctxPerSequence: 1.5 }, ["ctxPerSequence"]],
      [{ sequences: Number.NaN }, ["sequences"]],
      [{ sequences: Number.POSITIVE_INFINITY }, ["sequences"]],
      [{ ctxPerSequence: -1, sequences: -1 }, ["ctxPerSequence", "sequences"]],
    ] as const) {
      const result = estimateResidentBytes(componentFixture(), estimateShape(overrides));

      expect(result).toEqual({ known: false, reason: "invalid-shape", invalid: [...invalid] });
    }
  });

  test("a zero-token shape is valid and charges no per-token bytes", () => {
    const result = estimateResidentBytes(componentFixture(), estimateShape({ ctxPerSequence: 0 }));

    expect(result.known).toBe(true);
    if (result.known) {
      expect(result.bytes).toBe(1863);
      expect(result.breakdown).toContainEqual({ component: "attentionKv", bytes: 0 });
      expect(result.breakdown).toContainEqual({ component: "sparseIndex", bytes: 0 });
    }
  });
});

describe("componentsFromKvEnvelope", () => {
  for (const provenance of ["declared", "measured"] as const) {
    test(`carries ${provenance} provenance onto the losslessly mapped rows`, () => {
      const envelope = {
        key: { model: "qwen-test", ctx: 1024, kvType: "f16", slots: 1 },
        weightsBytes: 123,
        kvBytes: 456,
        workspaceBytes: 78,
        provenance,
      };

      const components = componentsFromKvEnvelope(envelope);

      expect(components.weights).toEqual({ known: true, value: 123, provenance });
      expect(components.staticOverhead).toEqual({ known: true, value: 78, provenance });
      expect(components.attentionKv.known).toBe(false);
      if (!components.attentionKv.known) {
        expect(components.attentionKv.reason).toBe("envelope-total-not-per-token");
        expect(components.attentionKv.envelopeTotal).toEqual({
          bytes: 456,
          model: "qwen-test",
          ctx: 1024,
          kvType: "f16",
          sequences: 1,
          provenance,
        });
      }
    });
  }

  test("marks rows outside the coarse envelope unknown instead of zero", () => {
    const components = componentsFromKvEnvelope({
      key: { model: "qwen-test", ctx: 1024, kvType: "f16", slots: 1 },
      weightsBytes: 123,
      kvBytes: 456,
      workspaceBytes: 78,
      provenance: "declared",
    });

    for (const row of [
      components.expertResidency,
      components.embeddingTable,
      components.draftWeights,
      components.visionEncoder,
      components.npuWorkspace,
      components.sparseIndex,
      components.recurrentState,
      components.speculativeState,
      components.prefixCache,
      components.perSequenceOverhead,
      components.generationHeadroom,
    ]) {
      expect(row).toEqual({
        known: false,
        provenance: "unknown",
        reason: "not-in-kv-envelope",
      });
    }
    expect(components.allocation).toEqual({
      kind: "runtime-defined",
      reason: "kv-envelope-allocation-unknown",
    });
  });
});
