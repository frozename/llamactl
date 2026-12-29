import { type AnyRouter, initTRPC, tracked, TRPCError } from "@trpc/server";

import type {
  ControlResult,
  SandboxClientProcedure,
  SandboxOffer,
  SandboxService,
} from "./service.js";

import cellPin from "../../../../vendor/cell.pin.json" with { type: "json" };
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

export type SandboxOperatorOffer =
  | { published: false; reason: "disabled" }
  | { published: true; offer: SandboxOffer; cell_commit?: string };

function current(): SandboxService | undefined {
  return [...published].at(-1)?.service;
}

function served(): SandboxService {
  const service = current();
  if (service === undefined) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "sandbox disabled" });
  }
  return service;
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

function plainObject(input: unknown): input is object {
  if (input === null || typeof input !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}

function operatorListClient(input: unknown): string | undefined {
  if (!plainObject(input) || Object.keys(input).some((key) => key !== "client")) {
    throw new TRPCError({ code: "BAD_REQUEST" });
  }
  const client = "client" in input ? input.client : undefined;
  if (client !== undefined && typeof client !== "string") {
    throw new TRPCError({ code: "BAD_REQUEST" });
  }
  return client;
}

function operatorOfferInput(input: unknown): void {
  if (!plainObject(input) || Object.keys(input).length > 0) {
    throw new TRPCError({ code: "BAD_REQUEST" });
  }
}

/**
 * The operator's read of what this node offers. Cell's offer needs client claims and ignores
 * which client asks, so it is read with a short offer-only credential for a live client; with
 * no live client nobody can lease, which reads as disabled. A client revoked between the pick
 * and Cell's credential check answers UNAUTHORIZED, so the read moves on to the next live one.
 * It changes no durable or lease state; like the operator list, minting the credential marks
 * the client for the in-memory revoked-client reaper.
 */
async function operatorOffer(
  ctx: { sandboxClaims?: SandboxClientClaims | undefined },
  input: unknown,
): Promise<SandboxOperatorOffer> {
  if (ctx.sandboxClaims !== undefined) throw new TRPCError({ code: "FORBIDDEN" });
  operatorOfferInput(input);
  const svc = current();
  if (svc === undefined) return { published: false, reason: "disabled" };
  for (const clientId of svc.clientIds()) {
    const bearer = svc.clientBearer(clientId, "sandbox.offer");
    const result = await svc.control.offer({ bearer, input: {} });
    const revoked =
      !result.ok && result.error.code === "UNAUTHORIZED" && !svc.clientIds().includes(clientId);
    if (!revoked) return { published: true, offer: unwrap(result), cell_commit: cellPin.commit };
  }
  return { published: false, reason: "disabled" };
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
  operatorOffer: procedure.query(({ ctx, input = {} }) => operatorOffer(ctx, input)),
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
