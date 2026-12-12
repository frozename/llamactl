import { z } from "zod";

export const RESIDENCY_APPLY_PROFILE_TOOL = "llamactl.residency.applyProfile";
export const MANAGED_PROFILE_PROTOCOL_VERSION = 1;
export const MANAGED_PROFILE_APPLY_PROCEDURE = "residencyApplyManagedProfile";
export const MANAGED_PROFILE_APPLY_TIMEOUT_MS = 600_000;
export const MANAGED_PROFILE_RESERVED_APPLY_PROCEDURE = "residencyApplyManagedProfileReserved";
export const MANAGED_PROFILE_RESERVATION_MAX_MS = 30_000;

export const profileMutationSchema = z.object({
  node: z.string().min(1),
  to: z.string().min(1),
  from: z.string().min(1).optional(),
  dryRun: z.boolean().default(true),
  confirm: z.boolean().default(false),
});

export const managedProfileMutationSchema = z.strictObject({
  ...profileMutationSchema.shape,
  version: z.literal(MANAGED_PROFILE_PROTOCOL_VERSION),
});

export const reservedProfileMutationSchema = z.strictObject({
  version: z.literal(MANAGED_PROFILE_PROTOCOL_VERSION),
  node: z.string().min(1).max(128),
  from: z.string().min(1).max(256),
  to: z.string().min(1).max(256),
  expectedOperationId: z.string().min(1).max(128),
  deadlineMs: z.number().int().positive(),
  confirm: z.literal(true),
});
export type ReservedProfileMutation = z.infer<typeof reservedProfileMutationSchema>;

export const residencyApplyProfileToolInput = z.strictObject({
  ...profileMutationSchema.shape,
  managed: z
    .boolean()
    .default(false)
    .describe("Require the named owner's managed profile protocol."),
});
