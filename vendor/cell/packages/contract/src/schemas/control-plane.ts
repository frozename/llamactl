import { z } from "zod";

import { decodeExecToken, matchesCappedExecExpiry } from "./claims.js";
import { hasNoCredentialContent } from "./credential-policy.js";
import { NodeSandboxRefusalSchema } from "./errors.js";
import {
  BunVersion,
  EpochSSchema,
  FLAVOUR_HOST_OS,
  FlavourSchema,
  isKindFlavour,
  isKindPreemptibility,
  isOfferedKind,
  LeaseIdSchema,
  NonnegativeInt,
  OsSchema,
  PositiveInt,
  ResourcesSchema,
  SandboxClassSchema,
  SandboxKindSchema,
  ToolchainsSchema,
  unique,
} from "./kinds-and-classes.js";
import { DisplayText, hasCliPrefix, Identifier, OpaqueCursor } from "./text.js";
import { DataPlaneVerbSchema } from "./verbs.js";

const nonnegative = z.number().nonnegative();
const percent = nonnegative.max(100);
const slots = z
  .strictObject({ total: NonnegativeInt, used: NonnegativeInt })
  .refine(({ used, total }) => used <= total, "Used slots cannot exceed total");
const pool = z.strictObject({
  memGiB: nonnegative,
  usedGiB: nonnegative,
  cpuQuotaPct: NonnegativeInt,
  slots,
});
const host = z.strictObject({
  load1: nonnegative,
  swapPct: percent,
  swapTrend: z.enum(["falling", "steady", "rising"]),
  freeDiskGiB: nonnegative,
  freeInodesPct: percent,
  onAc: z.boolean().optional(),
  thermal: z.enum(["nominal", "fair", "serious", "critical"]).optional(),
});
const guardBand = z.enum(["open", "throttled", "closed"]);
const guard = z.strictObject({
  state: guardBand,
  probes: z.array(z.strictObject({ workload: Identifier, value: nonnegative, ok: z.boolean() })),
});

export const AdmissionGateInputsSchema = z.strictObject({
  load1: nonnegative,
  hostMemoryAvailableGiB: nonnegative,
  swapPct: percent,
  guardBand,
});

export const SandboxOfferSchema = z
  .strictObject({
    node: Identifier,
    enabled: z.boolean(),
    draining: z.boolean(),
    os: OsSchema,
    arch: Identifier,
    cpuCount: PositiveInt,
    flavours: z.array(FlavourSchema).refine(unique, "Duplicate offer flavour"),
    pool,
    host,
    guard,
    kinds: z.array(SandboxKindSchema).refine(unique, "Duplicate offer kind"),
    classes: z.array(SandboxClassSchema),
    toolchains: ToolchainsSchema,
    contract: z.literal("v1"),
  })
  .refine(({ kinds, classes, flavours }) => {
    const classKinds = new Set(classes.map(({ kind }) => kind));
    const offeredFlavours = new Set(flavours);
    return (
      kinds.length === classKinds.size &&
      kinds.every((kind) => isOfferedKind(kind) && classKinds.has(kind)) &&
      unique(classes.map(({ id }) => id)) &&
      classes.every((entry) => entry.flavours.every((flavour) => offeredFlavours.has(flavour)))
    );
  }, "Offer kinds and flavours must cover exactly the offered kinds and all class flavours, with unique class IDs")
  .refine(
    ({ os, flavours }) => flavours.every((flavour) => FLAVOUR_HOST_OS[flavour] === os),
    "Offer flavours must run on the offer's host OS",
  );

export const AcquireRequestSchema = z.strictObject({
  client: Identifier,
  kind: SandboxKindSchema,
  class: Identifier,
  flavour: FlavourSchema.optional(),
  tag: DisplayText.refine(hasNoCredentialContent),
  ttlS: PositiveInt,
  priority: z.literal([0, 1, 2, 3]),
  preemptible: z.boolean(),
  requirements: z.strictObject({
    os: OsSchema.optional(),
    bun: BunVersion.optional(),
    repoKey: Identifier.refine(hasNoCredentialContent).optional(),
  }),
  waitMs: NonnegativeInt.max(30000),
});

function isDnsLabel(label: string): boolean {
  return (
    label.length <= 63 &&
    /^[A-Za-z0-9-]+$/.test(label) &&
    !label.startsWith("-") &&
    !label.endsWith("-")
  );
}
const ipv6 = z.ipv6();
const sshHost = z
  .string()
  .min(1)
  .max(253)
  .refine((host) => {
    if (host.startsWith("[") && host.endsWith("]")) {
      return ipv6.safeParse(host.slice(1, -1)).success;
    }
    return host.split(".").every(isDnsLabel);
  }, "Expected a DNS name or bracketed IPv6 literal");
const ssh = z.strictObject({
  host: sshHost,
  port: PositiveInt.max(65535),
  user: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/),
  hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/),
});
const leaseGrant = {
  leaseId: LeaseIdSchema,
  node: Identifier,
  expiresAt: EpochSSchema,
  kind: SandboxKindSchema,
  class: Identifier,
  flavour: FlavourSchema,
  workspaceKey: Identifier,
  limits: ResourcesSchema,
};
const selection = {
  node: leaseGrant.node,
  kind: leaseGrant.kind,
  class: leaseGrant.class,
  flavour: leaseGrant.flavour,
};
export const NodeGrantSchema = z
  .strictObject(selection)
  .refine(isKindFlavour, "Expected an offered kind with a compatible flavour");

export const AcquireResponseSchema = z.discriminatedUnion("ok", [
  z
    .strictObject({ ok: z.literal(true), ...leaseGrant, execToken: z.string(), ssh })
    .refine(isKindFlavour, "Expected an offered kind with a compatible flavour")
    .refine(
      ({ execToken, expiresAt, leaseId, node, kind, class: classId, workspaceKey }) => {
        const claims = decodeExecToken(execToken);
        if (claims === undefined) {
          return false;
        }
        return (
          matchesCappedExecExpiry(claims, expiresAt) &&
          claims.leaseId === leaseId &&
          claims.node === node &&
          claims.kind === kind &&
          claims.class === classId &&
          claims.workspaceKey === workspaceKey
        );
      },
      { path: ["execToken"], message: "Expected a v1 exec token matching the lease grant" },
    ),
  z.strictObject({
    ok: z.literal(false),
    reason: NodeSandboxRefusalSchema,
    detail: DisplayText.refine((value) => !hasCliPrefix(value)),
    retryAfterMs: NonnegativeInt.optional(),
  }),
]);

export const LeaseOutcomeSchema = z.strictObject({
  rc: z.int().optional(),
  secs: nonnegative.optional(),
  stage: DataPlaneVerbSchema.optional(),
});
export const LeaseSchema = z
  .strictObject({
    ...leaseGrant,
    client: Identifier,
    tag: DisplayText,
    createdAt: EpochSSchema,
    preemptible: z.boolean(),
    state: z.enum(["active", "released", "expired", "preempted"]),
  })
  .refine(isKindFlavour, "Expected an offered kind with a compatible flavour")
  .refine(isKindPreemptibility, "Preemptibility must match the granted kind");
const event = { id: OpaqueCursor, at: EpochSSchema, node: Identifier, client: Identifier };
export const SandboxEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...event, type: z.literal("refuse"), reason: NodeSandboxRefusalSchema }),
  z.strictObject({
    ...event,
    type: z.literal(["acquire", "renew"]),
    leaseId: LeaseIdSchema,
    expiresAt: EpochSSchema,
  }),
  z.strictObject({
    ...event,
    type: z.literal(["release", "expire", "reap", "preempt", "oom"]),
    leaseId: LeaseIdSchema,
  }),
]);

export const OfferRequestSchema = z.strictObject({});
export const RenewRequestSchema = z.strictObject({ leaseId: LeaseIdSchema, ttlS: PositiveInt });
export const RenewResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), expiresAt: EpochSSchema, execToken: z.string() }).refine(
    ({ execToken, expiresAt }) => {
      const claims = decodeExecToken(execToken);
      return claims !== undefined && matchesCappedExecExpiry(claims, expiresAt);
    },
    { path: ["execToken"], message: "Expected a v1 exec token matching the renewed expiry" },
  ),
  z.strictObject({ ok: z.literal(false), reason: z.enum(["Expired", "Unknown"]) }),
]);
export const ReleaseRequestSchema = z.strictObject({
  leaseId: LeaseIdSchema,
  outcome: LeaseOutcomeSchema.optional(),
});
export const ReleaseResponseSchema = z.strictObject({ released: z.literal(true) });
export const ListRequestSchema = z.strictObject({ client: Identifier.optional() });
export const ListResponseSchema = z.array(LeaseSchema);
export const EventsRequestSchema = z.strictObject({ lastEventId: OpaqueCursor.optional() });
export const DrainRequestSchema = z.strictObject({ draining: z.boolean() });
export const DrainResponseSchema = z.strictObject({ draining: z.boolean() });

function procedure<Rq extends z.ZodType, Rs extends z.ZodType>(
  request: Rq,
  response: Rs,
): z.ZodObject<{ request: Rq; response: Rs }> {
  return z.strictObject({ request, response });
}

export const ControlProceduresSchema = z.strictObject({
  "sandbox.offer": procedure(OfferRequestSchema, SandboxOfferSchema),
  "sandbox.acquire": procedure(AcquireRequestSchema, AcquireResponseSchema),
  "sandbox.renew": procedure(RenewRequestSchema, RenewResponseSchema),
  "sandbox.release": procedure(ReleaseRequestSchema, ReleaseResponseSchema),
  "sandbox.list": procedure(ListRequestSchema, ListResponseSchema),
  "sandbox.events": z.strictObject({ request: EventsRequestSchema, event: SandboxEventSchema }),
  "sandbox.drain": procedure(DrainRequestSchema, DrainResponseSchema),
});

export type SandboxOffer = z.infer<typeof SandboxOfferSchema>;
export type AdmissionGateInputs = z.infer<typeof AdmissionGateInputsSchema>;
export type NodeGrant = z.infer<typeof NodeGrantSchema>;
export type AcquireRequest = z.infer<typeof AcquireRequestSchema>;
export type AcquireResponse = z.infer<typeof AcquireResponseSchema>;
export type LeaseOutcome = z.infer<typeof LeaseOutcomeSchema>;
export type Lease = z.infer<typeof LeaseSchema>;
export type SandboxEvent = z.infer<typeof SandboxEventSchema>;
export type OfferRequest = z.infer<typeof OfferRequestSchema>;
export type RenewRequest = z.infer<typeof RenewRequestSchema>;
export type RenewResponse = z.infer<typeof RenewResponseSchema>;
export type ReleaseRequest = z.infer<typeof ReleaseRequestSchema>;
export type ReleaseResponse = z.infer<typeof ReleaseResponseSchema>;
export type ListRequest = z.infer<typeof ListRequestSchema>;
export type ListResponse = z.infer<typeof ListResponseSchema>;
export type EventsRequest = z.infer<typeof EventsRequestSchema>;
export type DrainRequest = z.infer<typeof DrainRequestSchema>;
export type DrainResponse = z.infer<typeof DrainResponseSchema>;
export type ControlProcedures = z.infer<typeof ControlProceduresSchema>;
