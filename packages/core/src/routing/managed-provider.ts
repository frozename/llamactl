import { z } from "zod";

export const managedId = z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/);
const pins = {
  openai: ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"],
  anthropic: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
};
const upstreamIds = new Set(Object.values(pins).flat());
const publicId = managedId.refine((id) => !upstreamIds.has(id));
const binding = {
  openai: { protocol: "responses", apiKeyRef: "$SIRIUS_INCLUDED_O" },
  anthropic: { protocol: "messages", apiKeyRef: "$SIRIUS_INCLUDED_A" },
} as const;
const kind = z.enum(["openai", "anthropic"]);
const model = z.strictObject({
  upstreamModelId: managedId,
  publicModelIds: z.array(publicId).min(1),
  protocol: z.enum(["responses", "messages"]),
  priceVersion: managedId,
});
export const ManagedProviderV1 = z
  .strictObject({
    schemaVersion: z.literal(1),
    name: managedId,
    kind,
    apiKeyRef: z.enum(["$SIRIUS_INCLUDED_O", "$SIRIUS_INCLUDED_A"]),
    poolId: managedId,
    generation: z.int().positive(),
    mode: z.enum(["DISABLED", "STRICT_INCLUDED_ONLY", "CONSERVATIVE_INCLUDED_ONLY"]),
    // Per-pool upstream concurrency read by the gateway; absent means single-flight.
    maxActive: z.int().min(1).max(16).optional(),
    // Lets a conservative pool admit up to maxActive instead of staying single-flight.
    conservativeConcurrency: z.boolean().optional(),
    models: z.array(model).min(1),
  })
  .refine(
    (p) =>
      p.apiKeyRef === binding[p.kind].apiKeyRef &&
      p.models.every(
        (m) =>
          pins[p.kind].includes(m.upstreamModelId) &&
          m.protocol === binding[p.kind].protocol &&
          m.priceVersion === m.upstreamModelId + "-global-standard-20261212",
      ),
  );
export type ManagedProvider = z.infer<typeof ManagedProviderV1>;
export const addManagedInput = z.strictObject({
  name: managedId,
  kind,
  poolId: managedId,
  models: z.array(model.pick({ upstreamModelId: true, publicModelIds: true })).min(1),
});
export function disabledProvider(
  input: z.infer<typeof addManagedInput>,
  generation: number,
): ManagedProvider {
  const { protocol, apiKeyRef } = binding[input.kind];
  return ManagedProviderV1.parse({
    ...input,
    schemaVersion: 1,
    generation,
    mode: "DISABLED",
    apiKeyRef,
    models: input.models.map((m) => ({
      ...m,
      protocol,
      priceVersion: m.upstreamModelId + "-global-standard-20261212",
    })),
  });
}

export function uniqueManagedBindings({
  providers,
  managedProviders = [],
}: {
  providers: { name: string }[];
  managedProviders?: ManagedProvider[] | undefined;
}): boolean {
  const names = new Set(providers.map((p) => p.name));
  const unique = (ids: string[]): boolean => new Set(ids).size === ids.length;
  const models = managedProviders.flatMap((p) => p.models);
  const ids = [...managedProviders.map((p) => p.name), ...models.flatMap((m) => m.publicModelIds)];
  return (
    managedProviders.every((p) => p.generation === managedProviders[0]?.generation) &&
    unique(managedProviders.map((p) => p.kind)) &&
    unique(managedProviders.map((p) => p.poolId)) &&
    unique(models.map((m) => m.upstreamModelId)) &&
    unique(ids) &&
    ids.every((id) => !names.has(id))
  );
}
