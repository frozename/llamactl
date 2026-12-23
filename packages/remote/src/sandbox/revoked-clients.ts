/**
 * Ends a revoked client's sandbox use. Cell checks a control credential only when a call or
 * stream starts, so removing a client from agent.yaml alone leaves its open event streams and
 * active leases running until their credential or lease expires.
 */
import type { BridgeCredential } from "./bridge-credential.js";
import type { SandboxService, SandboxServiceOptions } from "./service.js";

const LIVENESS_CHECK_MS = 1000;

// An agent runs one sandbox service, so open event streams are tracked by client id alone.
const openStreams = new Map<string, Set<AbortController>>();

export interface RevokedClientReaper {
  /** One sweep pass. It never rejects: a failure is logged and the next pass retries. */
  reap(): Promise<void>;
}

/**
 * A signal that also aborts once `clientId` leaves the live client list, or once the reaper
 * confirms that its credential was revoked or replaced. Only the reaper sees a replacement,
 * since the id stays in the list throughout.
 */
export function whileClientLive(
  clientIds: () => readonly string[],
  clientId: string,
  signal: AbortSignal | undefined,
): { signal: AbortSignal; stop(): void } {
  const left = new AbortController();
  const streams = openStreams.get(clientId) ?? new Set<AbortController>();
  openStreams.set(clientId, streams);
  streams.add(left);
  const timer = setInterval(() => {
    if (!clientIds().includes(clientId)) left.abort();
  }, LIVENESS_CHECK_MS);
  timer.unref();
  const stop = (): void => {
    clearInterval(timer);
    streams.delete(left);
    if (streams.size === 0 && openStreams.get(clientId) === streams) openStreams.delete(clientId);
  };
  left.signal.addEventListener("abort", stop, { once: true });
  return {
    signal: signal === undefined ? left.signal : AbortSignal.any([signal, left.signal]),
    stop,
  };
}

function endStreams(clientId: string): void {
  for (const stream of openStreams.get(clientId) ?? []) stream.abort();
}

// Waits for every task, so a pass never ends while one of its releases is still running.
async function settleAll(tasks: readonly Promise<unknown>[]): Promise<void> {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === "rejected") throw result.reason;
  }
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
 * A client counts as revoked once two consecutive usable reads of agent.yaml omit it, and its
 * credential as replaced once two consecutive usable reads give its id another token hash, so a
 * read of a partly written file ends nothing. A pass without a usable read changes no state: a
 * syntax error ends nobody's leases, and a count already started carries over it.
 *
 * A revoked client's active leases are released on every pass until it is configured again,
 * which also catches a grant from an acquire that was already waiting when it was revoked. A
 * replaced credential's id has its active leases released once; leases carry the id and not the
 * credential, so that can include the new holder's first leases. Either way the client's open
 * event streams end.
 */
export function createRevokedClientReaper(
  control: Pick<SandboxService["control"], "list" | "release">,
  bridge: Pick<BridgeCredential, "clientBearer" | "minted" | "releasing">,
  configured: () => readonly ConfiguredClient[] | undefined,
): RevokedClientReaper {
  // The token hash each client held at the last usable read, or undefined for a client seen
  // only through a credential the bridge minted for it.
  const settled = new Map<string, string | undefined>(
    configured()?.map(({ id, tokenHash }) => [id, tokenHash]),
  );
  // Clients whose credential the previous usable read omitted or changed.
  const changed = new Set<string>();

  async function releaseLeases(client: string): Promise<void> {
    const listed = await control.list({
      bearer: bridge.clientBearer(client, "sandbox.list"),
      input: {},
    });
    if (!listed.ok) {
      console.warn("[sandbox] could not list a revoked client's leases:", listed.error.message);
      return;
    }
    const active = listed.data.filter(({ state }) => state === "active");
    await settleAll(
      active.map(({ leaseId }) =>
        control.release({
          bearer: bridge.clientBearer(client, "sandbox.release"),
          input: { leaseId },
        }),
      ),
    );
  }

  function learn(live: ReadonlyMap<string, string>): void {
    const { minted, releasing } = bridge;
    for (const id of releasing) if (live.has(id)) releasing.delete(id);
    for (const id of minted) if (!settled.has(id) && !releasing.has(id)) settled.set(id, undefined);
    minted.clear();
    for (const [id, tokenHash] of live) if (!settled.has(id)) settled.set(id, tokenHash);
  }

  function confirm(live: ReadonlyMap<string, string>): { revoked: string[]; replaced: string[] } {
    const revoked: string[] = [];
    const replaced: string[] = [];
    for (const [id, before] of settled) {
      const now = live.get(id);
      if (now !== undefined && (before === undefined || now === before)) {
        settled.set(id, now);
        changed.delete(id);
      } else if (!changed.has(id)) {
        changed.add(id);
      } else {
        changed.delete(id);
        if (now === undefined) {
          settled.delete(id);
          revoked.push(id);
        } else {
          settled.set(id, now);
          replaced.push(id);
        }
      }
    }
    return { revoked, replaced };
  }

  async function pass(): Promise<void> {
    const read = configured();
    let replaced: string[] = [];
    if (read !== undefined) {
      const live = new Map(read.map(({ id, tokenHash }) => [id, tokenHash]));
      learn(live);
      const confirmed = confirm(live);
      for (const id of confirmed.revoked) bridge.releasing.add(id);
      for (const id of [...confirmed.revoked, ...confirmed.replaced]) endStreams(id);
      replaced = confirmed.replaced;
    }
    await settleAll([...bridge.releasing, ...replaced].map(releaseLeases));
  }

  return {
    async reap(): Promise<void> {
      try {
        await pass();
      } catch (error) {
        console.warn(
          "[sandbox] revoked client reap failed:",
          error instanceof Error ? error.message : error,
        );
      }
    },
  };
}

/**
 * One sweep pass. Cell's sweep runs first, so expiry and cleanup of other leases never wait on
 * a revoked client's container stops, and runs even when the reap would fail.
 */
export async function sweepThenReap(
  control: { sweep(): Promise<void> },
  reaper: RevokedClientReaper,
): Promise<void> {
  try {
    await control.sweep();
  } finally {
    await reaper.reap();
  }
}
