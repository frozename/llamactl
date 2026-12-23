import { createHash, type KeyObject, verify } from "node:crypto";
import { z } from "zod";

const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const receiptSchema = z.strictObject({
  version: z.literal(1),
  ordering: z.literal("serialized"),
  handoff: id,
  claim: digest,
  sequence: digest,
  seat: id,
  owner: id,
  model: z.string().min(1).max(512),
  url: z.string().min(1).max(1024),
  bodyDigest: digest,
  requestId: id,
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});

export type FleetSequenceReceipt = z.infer<typeof receiptSchema>;

export function verifyFleetSequenceReceipt(input: {
  token: string;
  publicKey: KeyObject;
  now: number;
  method: string;
  audience: string;
  body: string;
  route: Pick<FleetSequenceReceipt, "seat" | "owner" | "model" | "url" | "requestId">;
}): FleetSequenceReceipt | undefined {
  const { token, publicKey, now, method, audience, route, body } = input;
  if (
    publicKey.type !== "public" ||
    publicKey.asymmetricKeyType !== "ed25519" ||
    method !== "POST" ||
    route.url !== audience ||
    !Number.isSafeInteger(now) ||
    token.length > 4096
  ) {
    return undefined;
  }
  const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{86})$/u.exec(token);
  const encoded = parts?.[1];
  const signed = parts?.[2];
  if (encoded === undefined || signed === undefined) return undefined;
  try {
    const payload = Buffer.from(encoded, "base64url");
    const signature = Buffer.from(signed, "base64url");
    if (
      payload.toString("base64url") !== encoded ||
      signature.toString("base64url") !== signed ||
      !verify(null, Buffer.from("penumbra-fleet-request-v1." + encoded), publicKey, signature)
    ) {
      return undefined;
    }
    const parsed = receiptSchema.safeParse(JSON.parse(payload.toString("utf8")));
    if (!parsed.success) return undefined;
    const receipt = parsed.data;
    if (
      receipt.issuedAt > now ||
      receipt.expiresAt <= now ||
      receipt.expiresAt - receipt.issuedAt !== 30_000 ||
      receipt.seat !== route.seat ||
      receipt.owner !== route.owner ||
      receipt.url !== route.url ||
      receipt.model !== route.model ||
      receipt.requestId !== route.requestId ||
      receipt.bodyDigest !== createHash("sha256").update(body, "utf8").digest("hex")
    ) {
      return undefined;
    }
    return receipt;
  } catch {
    return undefined;
  }
}
