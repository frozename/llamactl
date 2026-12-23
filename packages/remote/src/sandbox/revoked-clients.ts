/**
 * Ends a revoked client's sandbox use. Cell checks a control credential only when a call or
 * stream starts, so removing a client from agent.yaml alone leaves its open event streams and
 * active leases running until their credential or lease expires.
 */
import type { BridgeCredential } from "./bridge-credential.js";
import type { SandboxService } from "./service.js";

const LIVENESS_CHECK_MS = 1000;

export interface RevokedClientReaper {
  /** One sweep pass. */
  reap(): Promise<void>;
}

/** A signal that also aborts once `clientId` leaves the live client list. */
export function whileClientLive(
  clientIds: () => readonly string[],
  clientId: string,
  signal: AbortSignal | undefined,
): { signal: AbortSignal; stop(): void } {
  const left = new AbortController();
  const timer = setInterval(() => {
    if (clientIds().includes(clientId)) return;
    clearInterval(timer);
    left.abort();
  }, LIVENESS_CHECK_MS);
  timer.unref();
  return {
    signal: signal === undefined ? left.signal : AbortSignal.any([signal, left.signal]),
    stop: (): void => {
      clearInterval(timer);
    },
  };
}

/**
 * A client counts as revoked once it is missing from the live list on two consecutive passes,
 * so one unreadable read of agent.yaml does not end its leases. Its active leases are then
 * released on every pass until it is live again, which also catches a grant from an acquire
 * that was already waiting when it was revoked.
 */
export function createRevokedClientReaper(
  control: Pick<SandboxService["control"], "list" | "release">,
  bridge: Pick<BridgeCredential, "clientBearer" | "releasing">,
  clientIds: () => readonly string[],
): RevokedClientReaper {
  let known = new Set(clientIds());
  const absent = new Set<string>();

  async function releaseLeases(client: string): Promise<void> {
    const listed = await control.list({
      bearer: bridge.clientBearer(client, "sandbox.list"),
      input: {},
    });
    if (!listed.ok) {
      console.warn("[sandbox] could not list a revoked client's leases:", listed.error.message);
      return;
    }
    for (const { leaseId, state } of listed.data) {
      if (state !== "active") continue;
      await control.release({
        bearer: bridge.clientBearer(client, "sandbox.release"),
        input: { leaseId },
      });
    }
  }

  return {
    async reap(): Promise<void> {
      const live = new Set(clientIds());
      const { releasing } = bridge;
      for (const id of releasing) if (live.has(id)) releasing.delete(id);
      for (const id of absent) {
        absent.delete(id);
        if (!live.has(id)) releasing.add(id);
      }
      for (const id of known) if (!live.has(id) && !releasing.has(id)) absent.add(id);
      known = live;
      for (const id of releasing) await releaseLeases(id);
    },
  };
}
