import type { ClusterNode } from "@llamactl/core/config/schema";

import { openaiProxy } from "@llamactl/core";
import { createTRPCClient } from "@trpc/client";
import { z } from "zod";

import type { AppRouter } from "../router.js";
import type {
  ManagedProfileDemandOwner,
  ManagedProfileDemandState,
} from "./managed-profile-demand-gateway.js";

import { buildPinnedLinks, makePinnedFetch, type PinnedFetch } from "../client/links.js";
import { readPeerText } from "../residency/peer-cold.js";
import {
  MANAGED_PROFILE_APPLY_PROCEDURE,
  MANAGED_PROFILE_APPLY_TIMEOUT_MS,
  MANAGED_PROFILE_PROTOCOL_VERSION,
} from "../residency/profile-protocol.js";

const statusEvidence = z.object({
  node: z.string(),
  managed: z.object({
    ownerNodeId: z.string(),
    ledger: z.enum(["available", "unavailable"]),
    profile: z.union([
      z.object({ kind: z.literal("selected"), profile: z.string().min(1) }),
      z.object({ kind: z.enum(["switching", "unselected", "unknown"]) }),
    ]),
    claims: z.array(
      z.object({ workload: z.string(), state: z.enum(["pending", "resident", "uncertain"]) }),
    ),
  }),
  leases: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("available"),
      scope: z.literal("serving-process"),
      workloads: z.array(
        z.object({ workload: z.string(), phase: z.enum(["open", "draining", "unloaded"]) }),
      ),
    }),
    z.object({ status: z.literal("unavailable") }),
  ]),
});

const modelList = z.object({ data: z.array(z.object({ id: z.string() })) });

function readEvidence(raw: unknown, nodeName: string): ManagedProfileDemandState | undefined {
  const parsed = statusEvidence.safeParse(raw);
  if (!parsed.success || parsed.data.node !== nodeName) return undefined;
  const { managed, leases } = parsed.data;
  return {
    ...managed,
    leases: leases.status === "available" ? leases.workloads : null,
  };
}

function ownerOrigin(node: ClusterNode): URL {
  const endpoint = URL.parse(node.endpoint);
  if (
    endpoint?.protocol !== "https:" ||
    endpoint.pathname !== "/" ||
    endpoint.username !== "" ||
    endpoint.password !== "" ||
    endpoint.search !== "" ||
    endpoint.hash !== "" ||
    (node.kind !== undefined && node.kind !== "agent") ||
    !node.certificate?.trim()
  ) {
    throw new Error("managed profile demand owner requires a named agent with pinned HTTPS");
  }
  return endpoint;
}

/** Uses the existing operator bearer, not a worker-RPC or public ingress credential. */
export function createPinnedManagedProfileDemandOwner(
  node: ClusterNode,
  bearer: string,
): ManagedProfileDemandOwner {
  const endpoint = ownerOrigin(node);
  if (bearer.trim() === "" || bearer !== bearer.trim()) {
    throw new Error("managed profile demand owner requires its operator bearer");
  }
  const pinned = makePinnedFetch(node);
  const noRedirect: PinnedFetch = (input, init) => pinned(input, { ...init, redirect: "error" });
  const controlPath = `/trpc/${MANAGED_PROFILE_APPLY_PROCEDURE}`;
  const controlFetch: PinnedFetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const isApply = init?.method === "POST" && url.pathname === controlPath;
    const options = { ...init, ...(isApply ? { timeout: false } : {}) };
    return noRedirect(input, options);
  };
  const client = createTRPCClient<AppRouter>({
    links: buildPinnedLinks({ ...node, endpoint: endpoint.origin }, bearer, () => controlFetch),
  });
  const authorization = `Bearer ${bearer}`;
  return {
    readState: async (signal) =>
      readEvidence(await client.residencyStatus.query({ node: node.name }, { signal }), node.name),
    apply: (to, from) =>
      client.residencyApplyManagedProfile.mutate(
        {
          version: MANAGED_PROFILE_PROTOCOL_VERSION,
          node: node.name,
          to,
          dryRun: false,
          confirm: true,
          ...(from === undefined ? {} : { from }),
        },
        { signal: AbortSignal.timeout(MANAGED_PROFILE_APPLY_TIMEOUT_MS) },
      ),
    hasServingModel: async (alias, signal): Promise<boolean> => {
      const res = await noRedirect(new URL("/v1/models", endpoint), {
        headers: { authorization, "cache-control": "no-store" },
        signal,
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error("managed profile demand owner model listing refused");
      }
      const body = await readPeerText(res, 1024 * 1024, signal);
      if (body === undefined) return false;
      const models = modelList.safeParse(JSON.parse(body));
      return models.success && models.data.data.filter(({ id }) => id === alias).length === 1;
    },
    chat: async (req): Promise<Response> => {
      const headers = new Headers({ authorization, "content-type": "application/json" });
      const accept = req.headers.get("accept");
      if (accept !== null) headers.set("accept", accept);
      // A full cold prefill can be silent past Bun's implicit 360s idle limit.
      const signal = AbortSignal.any([
        req.signal,
        AbortSignal.timeout(openaiProxy.upstreamTimeoutMs()),
      ]);
      const requestOptions = {
        method: "POST",
        headers,
        body: await req.text(),
        signal,
        timeout: false,
      };
      const response = await noRedirect(new URL("/v1/chat/completions", endpoint), requestOptions);
      const downstream = new Headers(response.headers);
      for (const name of [
        "content-encoding",
        "content-length",
        "transfer-encoding",
        "connection",
        "set-cookie",
      ]) {
        downstream.delete(name);
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: downstream,
      });
    },
  };
}
