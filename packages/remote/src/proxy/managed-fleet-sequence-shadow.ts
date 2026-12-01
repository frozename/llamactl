import {
  type FleetSequenceReceipt,
  verifyFleetSequenceReceipt,
} from "@llamactl/core/residency/fleet-sequence-receipt";
import { createHash, type KeyObject } from "node:crypto";

import type { ManagedProfileDemandBinding } from "./managed-profile-demand-gateway.js";

const receiptHeader = "x-penumbra-fleet-receipt";
const requestIdHeader = "x-penumbra-fleet-request-id";
const maximumClaimReads = 32;
const claimReadTimeoutMs = 250;
const maximumRecentRequests = 4_096;
const retryMemoryMs = 30_000;

type ClaimIdentity = Pick<FleetSequenceReceipt, "handoff" | "claim">;

export interface FleetSequenceObservation {
  readonly atMs: number;
  readonly ownerNodeId: string;
  readonly profile: string;
  readonly ordering: "serialized";
  readonly sequence: string;
  readonly logicalRequest: string;
}

export interface FleetSequenceShadowOptions {
  publicKey: KeyObject;
  audience: string;
  seatFor(binding: Readonly<ManagedProfileDemandBinding>): string | undefined;
  isClaimCurrent(claim: Readonly<ClaimIdentity>, signal: AbortSignal): Promise<boolean>;
  observe(event: FleetSequenceObservation): void;
  now?: () => number;
}

export function stripFleetSequenceHeaders(request: Request): Request {
  if (!request.headers.has(receiptHeader) && !request.headers.has(requestIdHeader)) return request;
  const headers = new Headers(request.headers);
  headers.delete(receiptHeader);
  headers.delete(requestIdHeader);
  return new Request(request, { headers });
}

export function createFleetSequenceShadow(
  options: FleetSequenceShadowOptions,
): (request: Request, binding: ManagedProfileDemandBinding, body: string) => void {
  const now = options.now ?? Date.now;
  let active = 0;
  const observed = new Map<string, number>();
  function remember(logicalRequest: string, atMs: number): boolean {
    for (const [key, until] of observed) {
      if (until > atMs) break;
      observed.delete(key);
    }
    if (observed.has(logicalRequest) || observed.size >= maximumRecentRequests) return false;
    observed.set(logicalRequest, atMs + retryMemoryMs);
    return true;
  }
  async function observeIfCurrent(
    request: Request,
    binding: ManagedProfileDemandBinding,
    body: string,
    token: string,
    requestId: string,
  ): Promise<void> {
    try {
      if (request.signal.aborted) return;
      const seat = options.seatFor(binding);
      if (seat === undefined) return;
      const receipt = verifyFleetSequenceReceipt({
        token,
        publicKey: options.publicKey,
        now: now(),
        method: request.method,
        audience: options.audience,
        body,
        route: {
          seat,
          owner: binding.ownerNodeId,
          model: binding.alias,
          url: request.url,
          requestId,
        },
      });
      if (receipt === undefined) return;
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(claimReadTimeoutMs)]);
      const current = await options.isClaimCurrent(
        { handoff: receipt.handoff, claim: receipt.claim },
        signal,
      );
      const atMs = now();
      if (!current || signal.aborted || atMs < receipt.issuedAt || atMs >= receipt.expiresAt)
        return;
      const logicalRequest = createHash("sha256")
        .update(JSON.stringify(["fleet-logical-request-v1", receipt.claim, receipt.requestId]))
        .digest("hex");
      if (!remember(logicalRequest, atMs)) return;
      options.observe({
        atMs,
        ownerNodeId: binding.ownerNodeId,
        profile: binding.profile,
        ordering: "serialized",
        sequence: receipt.sequence,
        logicalRequest,
      });
    } catch {
      // Neither lookup nor telemetry can authorize or stall dispatch.
    } finally {
      // An implementation that ignores cancellation must not defeat the lookup bound.
      active--;
    }
  }

  return (request, binding, body): void => {
    const token = request.headers.get(receiptHeader);
    const requestId = request.headers.get(requestIdHeader);
    if (token === null || requestId === null || active >= maximumClaimReads) return;
    active++;
    void observeIfCurrent(request, binding, body, token, requestId);
  };
}
