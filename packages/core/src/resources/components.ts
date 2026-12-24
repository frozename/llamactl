// Qwen4 memory-model foundation: byte accounting must distinguish unknown
// evidence from a measured zero so admission never silently under-charges.

import type { KvEnvelope } from "./memory.js";

export type Provenance = "measured" | "derived-from-config" | "declared" | "unknown";
export type KnownProvenance = Exclude<Provenance, "unknown">;

export interface Known<T> {
  known: true;
  value: T;
  provenance: KnownProvenance;
  source?: string;
  assumptions?: string[];
}

export interface Unknown {
  known: false;
  provenance: "unknown";
  reason: string;
}

export type Component<T> = Known<T> | Unknown;

export interface KvEnvelopeTotal {
  bytes: number;
  model: string;
  ctx: number;
  kvType: string;
  sequences: number;
  provenance: KnownProvenance;
}

export type AttentionKvComponent =
  | Known<Record<string, number>>
  | (Unknown & { envelopeTotal?: KvEnvelopeTotal });

type NonSparseAllocationPolicy =
  | { kind: "static-per-session"; sessions: number; ctxPerSession: number }
  | { kind: "shared-paged"; pageTokens: number; poolBytes: number | null }
  | {
      kind: "hybrid-recurrent-attention";
      maxSequences: number;
      attention: "static" | "paged";
      poolBytes: number | null;
    }
  | { kind: "runtime-defined"; reason: string };

export type AllocationPolicy =
  | NonSparseAllocationPolicy
  | { kind: "sparse-attention"; base: NonSparseAllocationPolicy };

// Routed-expert weights, counted apart from `weights`. Only residentFraction
// of totalBytes stays resident; the rest is streamed from SSD on demand and,
// like an ssd-offloaded embedding table, charges no resident bytes.
export interface ExpertResidency {
  totalBytes: number;
  residentFraction: number;
}

export interface MemoryComponentsV1 {
  schemaVersion: 1;
  weights: Component<number>;
  expertResidency: Component<ExpertResidency>;
  embeddingTable: Component<{ bytes: number; placement: "resident" | "ssd-offloaded" }>;
  draftWeights: Component<number>;
  visionEncoder: Component<number>;
  npuWorkspace: Component<number>;
  staticOverhead: Component<number>;
  attentionKv: AttentionKvComponent;
  sparseIndex: Component<number>;
  recurrentState: Component<number>;
  speculativeState: Component<number>;
  prefixCache: Component<{ budgetBytes: number }>;
  perSequenceOverhead: Component<number>;
  generationHeadroom: Component<number>;
  allocation: AllocationPolicy;
}

export const KV_TYPE_BYTES_PER_ELEMENT = {
  f32: 4,
  f16: 2,
  bf16: 2,
  q8_0: 34 / 32,
  q5_1: 24 / 32,
  q5_0: 22 / 32,
  q4_1: 20 / 32,
  q4_0: 18 / 32,
  iq4_nl: 18 / 32,
} as const;

export function kvTypeBytesPerElement(kvType: string): Component<number> {
  if (!Object.hasOwn(KV_TYPE_BYTES_PER_ELEMENT, kvType)) {
    return { known: false, provenance: "unknown", reason: "kvType-not-in-table" };
  }
  const bytes = KV_TYPE_BYTES_PER_ELEMENT[kvType as keyof typeof KV_TYPE_BYTES_PER_ELEMENT];
  return { known: true, value: bytes, provenance: "declared" };
}

export type MemoryComponentName = Exclude<keyof MemoryComponentsV1, "allocation" | "schemaVersion">;

export interface ResidentBytesBreakdownEntry {
  component: MemoryComponentName;
  bytes: number;
}

export interface ResidentBytesShape {
  ctxPerSequence: number;
  sequences: number;
  kvType: string;
}

export type ResidentBytesShapeCount = Exclude<keyof ResidentBytesShape, "kvType">;

export type ResidentBytesEstimate =
  | { known: true; bytes: number; breakdown: ResidentBytesBreakdownEntry[] }
  | { known: false; reason: "missing-components"; missing: string[] }
  | { known: false; reason: "invalid-shape"; invalid: ResidentBytesShapeCount[] };

function validBytes(bytes: number): boolean {
  return Number.isFinite(bytes) && bytes >= 0;
}

function scaledNumber(component: Component<number>, scale: number): number | null {
  if (!component.known) return null;
  const bytes = component.value * scale;
  return validBytes(bytes) ? bytes : null;
}

function expertResidencyBytes(component: Component<ExpertResidency>): number | null {
  if (!component.known) return null;
  const { totalBytes, residentFraction } = component.value;
  if (
    !Number.isFinite(residentFraction) ||
    residentFraction < 0 ||
    residentFraction > 1 ||
    !validBytes(totalBytes)
  ) {
    return null;
  }
  return totalBytes * residentFraction;
}

function embeddingTableBytes(
  component: Component<{ bytes: number; placement: "resident" | "ssd-offloaded" }>,
): number | null {
  if (!component.known) return null;
  const { bytes, placement } = component.value;
  if (!validBytes(bytes)) return null;
  return placement === "resident" ? bytes : 0;
}

function prefixCacheBytes(component: Component<{ budgetBytes: number }>): number | null {
  if (!component.known) return null;
  return validBytes(component.value.budgetBytes) ? component.value.budgetBytes : null;
}

function attentionKvBytes(
  component: AttentionKvComponent,
  kvType: string,
  tokenSequences: number,
): number | null {
  if (!component.known) return null;
  const basePerToken = component.value[kvType];
  if (basePerToken === undefined || !validBytes(basePerToken)) return null;

  // Unqualified rows are alternative base encodings; only the shape's kvType is
  // charged. Every colon-qualified row (for example mtp:f16) is charged on top,
  // whatever its suffix, so a component must list only the qualified rows its
  // deployment runs: alternative encodings of one state would both be charged.
  let perToken = basePerToken;
  for (const [key, value] of Object.entries(component.value)) {
    if (key === kvType || !key.includes(":")) continue;
    if (!validBytes(value)) return null;
    perToken += value;
  }

  const bytes = perToken * tokenSequences;
  return validBytes(bytes) ? bytes : null;
}

// Charges exactly the shape it is given and does not read
// components.allocation. A static-per-session runtime preallocates
// sessions x ctxPerSession and a shared-paged one holds poolBytes whatever
// the live shape, so admission must size the shape from the allocation
// policy first or it will under-charge.
export function estimateResidentBytes(
  components: MemoryComponentsV1,
  shape: ResidentBytesShape,
): ResidentBytesEstimate {
  const invalid = (["ctxPerSequence", "sequences"] as const).filter(
    (field) => !Number.isSafeInteger(shape[field]) || shape[field] < 0,
  );
  if (invalid.length > 0) return { known: false, reason: "invalid-shape", invalid };

  const tokenSequences = shape.ctxPerSequence * shape.sequences;
  const breakdown: ResidentBytesBreakdownEntry[] = [];
  const missing: string[] = [];

  function add(component: MemoryComponentName, bytes: number | null): void {
    if (bytes === null) {
      missing.push(component);
      return;
    }
    breakdown.push({ component, bytes });
  }

  add("weights", scaledNumber(components.weights, 1));
  add("expertResidency", expertResidencyBytes(components.expertResidency));
  add("embeddingTable", embeddingTableBytes(components.embeddingTable));
  add("draftWeights", scaledNumber(components.draftWeights, 1));
  add("visionEncoder", scaledNumber(components.visionEncoder, 1));
  add("npuWorkspace", scaledNumber(components.npuWorkspace, 1));
  add("staticOverhead", scaledNumber(components.staticOverhead, 1));
  add("attentionKv", attentionKvBytes(components.attentionKv, shape.kvType, tokenSequences));
  add("sparseIndex", scaledNumber(components.sparseIndex, tokenSequences));
  add("recurrentState", scaledNumber(components.recurrentState, shape.sequences));
  add("speculativeState", scaledNumber(components.speculativeState, shape.sequences));
  add("prefixCache", prefixCacheBytes(components.prefixCache));
  add("perSequenceOverhead", scaledNumber(components.perSequenceOverhead, shape.sequences));
  add("generationHeadroom", scaledNumber(components.generationHeadroom, 1));

  if (missing.length > 0) return { known: false, reason: "missing-components", missing };

  let bytes = 0;
  for (const row of breakdown) {
    bytes += row.bytes;
  }
  return { known: true, bytes, breakdown };
}

function notInKvEnvelope<T>(): Component<T> {
  return { known: false, provenance: "unknown", reason: "not-in-kv-envelope" };
}

export function componentsFromKvEnvelope(envelope: KvEnvelope): MemoryComponentsV1 {
  return {
    schemaVersion: 1,
    weights: {
      known: true,
      value: envelope.weightsBytes,
      provenance: envelope.provenance,
    },
    expertResidency: notInKvEnvelope(),
    embeddingTable: notInKvEnvelope(),
    draftWeights: notInKvEnvelope(),
    visionEncoder: notInKvEnvelope(),
    npuWorkspace: notInKvEnvelope(),
    staticOverhead: {
      known: true,
      value: envelope.workspaceBytes,
      provenance: envelope.provenance,
    },
    attentionKv: {
      known: false,
      provenance: "unknown",
      reason: "envelope-total-not-per-token",
      envelopeTotal: {
        bytes: envelope.kvBytes,
        model: envelope.key.model,
        ctx: envelope.key.ctx,
        kvType: envelope.key.kvType,
        sequences: envelope.key.slots,
        provenance: envelope.provenance,
      },
    },
    sparseIndex: notInKvEnvelope(),
    recurrentState: notInKvEnvelope(),
    speculativeState: notInKvEnvelope(),
    prefixCache: notInKvEnvelope(),
    perSequenceOverhead: notInKvEnvelope(),
    generationHeadroom: notInKvEnvelope(),
    allocation: { kind: "runtime-defined", reason: "kv-envelope-allocation-unknown" },
  };
}
