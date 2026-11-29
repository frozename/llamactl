import { describe, expect, test } from "bun:test";

import {
  collectEvalProvenance,
  hfRevisionFromPath,
  type ProvenanceInput,
  type ProvenanceReaders,
} from "../../src/perf/provenance.js";

const GGUF_DIGEST = "b".repeat(64);

const readers: ProvenanceReaders = {
  sha256File: () => GGUF_DIGEST,
  engineVersion: () => ({ version: "1", commit: null }),
  hostname: () => "test-host",
};

function inputForSnapshot(
  segment: string,
  overrides: Partial<ProvenanceInput> = {},
): ProvenanceInput {
  return {
    engine: "gufo",
    gguf_path: `/hf/models--org--repo/snapshots/${segment}/m.gguf`,
    quant: "Q4_K_M",
    ctx: 4096,
    flags: [],
    ...overrides,
  };
}

function hfRevisionReason(p: Awaited<ReturnType<typeof collectEvalProvenance>>): string {
  const reason: unknown = p.unavailable.hf_revision;
  expect(typeof reason).toBe("string");
  if (typeof reason !== "string") return "";
  expect(reason.trim()).not.toBe("");
  return reason;
}

describe("HF snapshot commit validation", () => {
  test("rejects a 41-character lowercase hex snapshot segment", () => {
    const segment = "a".repeat(41);

    expect(
      hfRevisionFromPath(`/hf/models--org--repo/snapshots/${segment}/m-Q4_K_M.gguf`),
    ).toBeNull();
  });

  test("rejects a 64-character lowercase hex snapshot segment", () => {
    const segment = "c".repeat(64);

    expect(
      hfRevisionFromPath(`/hf/models--org--repo/snapshots/${segment}/m-Q4_K_M.gguf`),
    ).toBeNull();
  });

  test("collectEvalProvenance rejects a 41-character segment with an explanatory reason", async () => {
    const segment = "a".repeat(41);

    const p = await collectEvalProvenance(inputForSnapshot(segment), readers);

    expect(p.hf_revision).toBeNull();
    const reason = hfRevisionReason(p);
    expect(reason).toContain(segment);
    expect(reason).toContain("40-character lowercase hex");
  });

  test("collectEvalProvenance lets a caller reason win for an invalid snapshot segment", async () => {
    const segment = "a".repeat(41);

    const p = await collectEvalProvenance(
      inputForSnapshot(segment, { reasons: { hf_revision: "caller says X" } }),
      readers,
    );

    expect(p.hf_revision).toBeNull();
    expect(hfRevisionReason(p)).toContain("caller says X");
  });

  test("collectEvalProvenance rejects a 64-character segment without rejecting the GGUF digest", async () => {
    const segment = "c".repeat(64);

    const p = await collectEvalProvenance(inputForSnapshot(segment), readers);

    expect(p.hf_revision).toBeNull();
    hfRevisionReason(p);
    expect(p.gguf_sha256).toBe(GGUF_DIGEST);
  });
});
