import { type AnyRouter, initTRPC, tracked, TRPCError } from "@trpc/server";

import type { ControlResult, SandboxClientProcedure, SandboxService } from "./service.js";

import { recordSandboxAcquire } from "../server/metrics.js";
import {
  requireSandboxClaims,
  type SandboxClientClaims,
  type SandboxRequestContext,
} from "../server/sandbox-auth.js";
import { whileClientLive } from "./revoked-clients.js";

export type { SandboxService } from "./service.js";

declare module "../router.js" {
  interface AgentRouterContext {
    sandboxClaims?: SandboxClientClaims;
  }
}

const published = new Set<{ service: SandboxService }>();

export function publishSandboxService(service: SandboxService): () => void {
  const entry = { service };
  published.add(entry);
  return () => {
    published.delete(entry);
  };
}

function served(): SandboxService {
  const entry = [...published].at(-1);
  if (entry === undefined) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "sandbox disabled" });
  }
  return entry.service;
}

function unwrap<T>(result: ControlResult<T>): T {
  if (!result.ok) throw new TRPCError(result.error);
  return result.data;
}

function clientCall(
  ctx: { sandboxClaims?: SandboxClientClaims | undefined },
  procedure: SandboxClientProcedure,
): { svc: SandboxService; clientId: string; bearer: string } {
  const { sandboxClaims } = ctx;
  const { clientId } = requireSandboxClaims(sandboxClaims === undefined ? {} : { sandboxClaims });
  const svc = served();
  return { svc, clientId, bearer: svc.clientBearer(clientId, procedure) };
}

function reserve(counts: Map<string, number>, clientId: string): () => void {
  const count = counts.get(clientId) ?? 0;
  if (count >= 4) throw new TRPCError({ code: "TOO_MANY_REQUESTS" });
  counts.set(clientId, count + 1);
  return () => {
    const remaining = (counts.get(clientId) ?? 1) - 1;
    if (remaining === 0) counts.delete(clientId);
    else counts.set(clientId, remaining);
  };
}

/** Counts one acquire under its client: granted, refused with the node's reason, or error. */
async function countedAcquire<T extends { ok: true } | { ok: false; reason: string }>(
  clientId: string | undefined,
  acquire: () => Promise<T>,
): Promise<T> {
  try {
    const response = await acquire();
    if (clientId !== undefined) {
      if (response.ok) recordSandboxAcquire(clientId, "granted");
      else recordSandboxAcquire(clientId, "refused", response.reason);
    }
    return response;
  } catch (error) {
    if (clientId !== undefined) {
      const code = error instanceof TRPCError ? error.code : "INTERNAL_SERVER_ERROR";
      recordSandboxAcquire(clientId, "error", code);
    }
    throw error;
  }
}

function operatorListClient(input: unknown): string | undefined {
  if (
    input === null ||
    typeof input !== "object" ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) ||
    Object.keys(input).some((key) => key !== "client")
  ) {
    throw new TRPCError({ code: "BAD_REQUEST" });
  }
  const client = "client" in input ? input.client : undefined;
  if (client !== undefined && typeof client !== "string") {
    throw new TRPCError({ code: "BAD_REQUEST" });
  }
  return client;
}

const t = initTRPC.context<SandboxRequestContext>().create({
  errorFormatter({ path, shape }) {
    if (path?.startsWith("sandbox.") !== true) return shape;
    const { stack: _stack, ...data } = shape.data;
    return { ...shape, data };
  },
});

export function withSandboxErrorFormatter<T extends AnyRouter>(router: T): T {
  // tRPC formats HTTP and SSE errors with the root router's configuration.
  return t.mergeRouters(router, t.router({}));
}

const procedure = t.procedure.input((raw: unknown) => raw);
const acquires = new Map<string, number>();
const streams = new Map<string, number>();

export const sandboxRouter = t.router({
  offer: procedure.query(async ({ ctx, input = {} }) => {
    const { svc, bearer } = clientCall(ctx, "sandbox.offer");
    return unwrap(await svc.control.offer({ bearer, input }));
  }),
  acquire: procedure.mutation(({ ctx, input = {} }) =>
    countedAcquire(ctx.sandboxClaims?.clientId, async () => {
      const { svc, bearer, clientId } = clientCall(ctx, "sandbox.acquire");
      const release = reserve(acquires, clientId);
      try {
        return unwrap(await svc.control.acquire({ bearer, input }));
      } finally {
        release();
      }
    }),
  ),
  renew: procedure.mutation(async ({ ctx, input = {} }) => {
    const { svc, bearer } = clientCall(ctx, "sandbox.renew");
    return unwrap(await svc.control.renew({ bearer, input }));
  }),
  release: procedure.mutation(async ({ ctx, input = {} }) => {
    const { svc, bearer } = clientCall(ctx, "sandbox.release");
    return unwrap(await svc.control.release({ bearer, input }));
  }),
  list: procedure.query(async ({ ctx, input = {} }) => {
    if (ctx.sandboxClaims !== undefined) {
      const { svc, bearer } = clientCall(ctx, "sandbox.list");
      return unwrap(await svc.control.list({ bearer, input }));
    }
    // DEC-9 adds an operator view of the live configured clients' leases.
    const client = operatorListClient(input);
    const svc = served();
    const leases = [];
    for (const id of svc.clientIds()) {
      if (client !== undefined && id !== client) continue;
      const bearer = svc.clientBearer(id, "sandbox.list");
      for (const lease of unwrap(await svc.control.list({ bearer, input: { client: id } }))) {
        leases.push(lease);
      }
    }
    return leases;
  }),
  events: procedure.subscription(async function* ({ ctx, input = {}, signal }) {
    const { svc, bearer, clientId } = clientCall(ctx, "sandbox.events");
    const release = reserve(streams, clientId);
    const live = whileClientLive(() => svc.clientIds(), clientId, signal);
    try {
      const events = unwrap(await svc.control.events({ bearer, input, signal: live.signal }));
      for await (const { id, data } of events) yield tracked(id, data);
    } finally {
      live.stop();
      release();
    }
  }),
  drain: procedure.mutation(async ({ ctx, input = {} }) => {
    if (ctx.sandboxClaims !== undefined) throw new TRPCError({ code: "FORBIDDEN" });
    const svc = served();
    return unwrap(await svc.control.drain({ bearer: svc.operatorBearer(), input }));
  }),
});
