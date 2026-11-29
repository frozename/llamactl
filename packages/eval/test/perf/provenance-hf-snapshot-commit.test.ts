import { describe, expect, test } from "bun:test";

import {
  collectEvalProvenance,
  hfRevisionFromPath,
  hfSnapshotSegment,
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

  test("an earlier non-HF snapshots directory does not shadow the HF commit", async () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const path = `/mnt/snapshots/daily/hf/hub/models--o--r/snapshots/${commit}/m.gguf`;

    expect(hfRevisionFromPath(path)).toBe(commit);
    expect(hfSnapshotSegment(path)).toBe(commit);

    const p = await collectEvalProvenance(inputForSnapshot(commit, { gguf_path: path }), readers);
    expect(p.hf_revision).toBe(commit);
    expect(p.unavailable.hf_revision).toBeUndefined();
  });

  test("a non-hex segment under models--*/snapshots/ keeps the named reason", async () => {
    const path = "/mnt/snapshots/daily/hf/hub/models--o--r/snapshots/main/m.gguf";

    expect(hfRevisionFromPath(path)).toBeNull();
    expect(hfSnapshotSegment(path)).toBe("main");

    const p = await collectEvalProvenance(inputForSnapshot("main", { gguf_path: path }), readers);
    expect(p.hf_revision).toBeNull();
    const reason = hfRevisionReason(p);
    expect(reason).toContain("'main'");
    expect(reason).toContain("40-character lowercase hex");
    expect(reason).not.toContain("daily");
  });

  test("a snapshots directory outside the HF cache shape stays plainly unavailable", async () => {
    const path = "/mnt/snapshots/daily/m.gguf";

    expect(hfRevisionFromPath(path)).toBeNull();
    expect(hfSnapshotSegment(path)).toBeNull();

    const p = await collectEvalProvenance(inputForSnapshot("x", { gguf_path: path }), readers);
    expect(p.hf_revision).toBeNull();
    const reason = hfRevisionReason(p);
    expect(reason).toContain("not under an HF snapshots/<rev>/ directory");
    expect(reason).not.toContain("daily");
  });
});
