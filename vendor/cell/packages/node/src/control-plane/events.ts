import { EventsRequestSchema, type SandboxEvent, SandboxEventSchema } from "@cell/contract";

import type { LeaseEvent } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { ControlEvent, ControlEventsRequest, ControlPlane } from "./types.js";

import { badRequest, type ControlAuth, internalError, reply } from "./auth.js";

const maxTimeoutMs = 2_147_483_647;

type EventWake = { wait(signal: AbortSignal, ms: number): Promise<void>; wake(): void };

export function createEventWake(): EventWake {
  const waiting = new Set<() => void>();
  function wait(signal: AbortSignal, ms: number): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        waiting.delete(finish);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.min(ms, maxTimeoutMs));
      waiting.add(finish);
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  return {
    wait,
    wake: (): void => {
      for (const finish of waiting) finish();
    },
  };
}

function renderEvent(node: string, event: LeaseEvent): SandboxEvent | undefined {
  const header = { id: event.cursor, at: event.atS, node, client: event.client };
  switch (event.kind) {
    case "cleaned":
    case "retire":
      return undefined;
    case "refuse":
      return SandboxEventSchema.parse({ ...header, type: event.kind, reason: event.reason });
    case "acquire":
    case "renew":
      return SandboxEventSchema.parse({
        ...header,
        type: event.kind,
        leaseId: event.leaseId,
        expiresAt: event.expiresAtS,
      });
    case "expire":
    case "oom":
    case "preempt":
    case "reap":
    case "release":
      return SandboxEventSchema.parse({ ...header, type: event.kind, leaseId: event.leaseId });
  }
}

type EventOptions = {
  node: string;
  clock: () => number;
  pageSize: number;
  pollMs: number;
  maxStreamS?: number;
  wake: EventWake;
  closed: AbortSignal;
};

type Stream = {
  client: string;
  after: number;
  signal: AbortSignal;
  remainingMs: () => number;
};

async function* readStream(
  store: LeaseStore,
  options: EventOptions,
  stream: Stream,
): AsyncGenerator<ControlEvent, void, unknown> {
  const { client, signal, remainingMs } = stream;
  const live = (): boolean => !signal.aborted && remainingMs() > 0;
  let after = stream.after;
  try {
    // §3.3: "Replay strictly after the supplied lastEventId, then continue with live events without a gap."
    // Both phases read the same durable sequence, so no live handoff needs a second queue.
    while (live()) {
      const page = store.readEvents(client, after, options.pageSize);
      if (page.length === 0) {
        await options.wake.wait(signal, Math.min(options.pollMs, remainingMs()));
      }
      for (const row of page) {
        if (!live()) return;
        after = row.id;
        const data = renderEvent(options.node, row);
        if (data !== undefined) yield { id: data.id, data };
      }
    }
  } catch {
    const { error } = internalError();
    throw Object.assign(new Error(error.message), error);
  }
}

export function eventsHandler(
  auth: ControlAuth,
  store: LeaseStore,
  options: EventOptions,
): ControlPlane["events"] {
  return auth.client(
    "sandbox.events",
    EventsRequestSchema,
    ({ lastEventId }, claims, request: ControlEventsRequest) => {
      const after =
        lastEventId === undefined
          ? store.eventTail()
          : store.resolveCursor(claims.client, lastEventId);
      if (after === undefined) return badRequest();
      const signal = AbortSignal.any([request.signal, options.closed]);
      // §3.2: "The handler must end the subscription with return no later than credential expiry."
      const max = options.maxStreamS === undefined ? Infinity : options.maxStreamS * 1000;
      const now = performance.now();
      const deadline = now + Math.min(max, (claims.exp - options.clock()) * 1000);
      const remainingMs = (): number =>
        Math.min(deadline - performance.now(), (claims.exp - options.clock()) * 1000);
      return reply(
        readStream(store, options, { client: claims.client, after, signal, remainingMs }),
      );
    },
  );
}
