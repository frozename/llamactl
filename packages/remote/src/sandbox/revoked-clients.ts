/**
 * Ends a revoked client's sandbox use. Cell checks a control credential only when a call or
 * stream starts, so removing a client from agent.yaml alone leaves its open event streams and
 * active leases running until their credential or lease expires.
 */
import type { BridgeCredential } from "./bridge-credential.js";
import type { SandboxService, SandboxServiceOptions } from "./service.js";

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

type ConfiguredClient = { readonly id: string; readonly tokenHash: string };

/**
 * The clients a usable read of agent.yaml configures, none once its block sets `enabled: false`,
 * or undefined when no usable block was read. Without a block reader only an enabled read is
 * usable, since a disable then reads the same as a failed read.
 */
export function configuredClients(
  input: Pick<SandboxServiceOptions, "liveBlock" | "liveSettings">,
): () => readonly ConfiguredClient[] | undefined {
  const { liveBlock, liveSettings } = input;
  if (liveBlock === undefined) {
    return () => {
      const settings = liveSettings();
      return settings.enabled ? settings.clients : undefined;
    };
  }
  return () => {
    const block = liveBlock();
    if (block === undefined) return undefined;
    return block.enabled ? block.clients : [];
  };
}

/**
 * A client counts as revoked once two consecutive usable reads of agent.yaml omit it, so a read
 * of a partly written file does not end its leases. A pass without a usable read changes no
 * state: a syntax error ends nobody's leases, and a count already started carries over it. A
 * revoked client's active leases are released on every pass until it is configured again,
 * which also catches a grant from an acquire that was already waiting when it was revoked.
 */
export function createRevokedClientReaper(
  control: Pick<SandboxService["control"], "list" | "release">,
  bridge: Pick<BridgeCredential, "clientBearer" | "releasing">,
  configured: () => readonly ConfiguredClient[] | undefined,
): RevokedClientReaper {
  let known = new Set(configured()?.map(({ id }) => id));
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

  function advance(live: ReadonlySet<string>): void {
    const { releasing } = bridge;
    for (const id of releasing) if (live.has(id)) releasing.delete(id);
    for (const id of absent) if (!live.has(id)) releasing.add(id);
    absent.clear();
    for (const id of known) if (!live.has(id) && !releasing.has(id)) absent.add(id);
    known = live;
  }

  return {
    async reap(): Promise<void> {
      const read = configured();
      if (read !== undefined) advance(new Set(read.map(({ id }) => id)));
      for (const id of bridge.releasing) await releaseLeases(id);
    },
  };
}
