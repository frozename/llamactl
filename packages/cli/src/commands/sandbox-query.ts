import {
  ControlProceduresSchema,
  type Lease,
  type ListResponse,
  type SandboxOffer,
} from "@cell/contract";
import { type ClientNode, decodeWireJson, DeferError } from "@cell/sdk";
import { createHash, X509Certificate } from "node:crypto";
import { checkServerIdentity } from "node:tls";
import { z } from "zod";

import { scanLeaseReply } from "./sandbox-lease-scan.js";

declare global {
  // Bun 1.4.3 accepts false to disable environment proxies. The pinned types omit it.
  function fetch(
    input: string | URL | Request,
    init?: BunFetchRequestInit | (Omit<BunFetchRequestInit, "proxy"> & { proxy: false }),
  ): Promise<Response>;
}

const reply = z.strictObject({ result: z.strictObject({ data: z.unknown() }) });
const deadlineMs = 5000;
// The lease lookup reads the client's whole history, so it gets the SDK's control deadline.
const leaseDeadlineMs = 30_000;
const maxBytes = 1024 * 1024;

async function replyBody(response: Response): Promise<ReadableStream<Uint8Array>> {
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new DeferError("transport");
  }
  return response.body;
}

async function boundedReply(response: Response): Promise<unknown> {
  const reader = (await replyBody(response)).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.length;
      if (length > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new DeferError("transport");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return reply.parse(decodeWireJson(text.decode(Buffer.concat(chunks, length)))).result.data;
}

function tlsOptions(node: ClientNode, url: URL, approve: () => void): BunFetchRequestInitTLS {
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return {
    rejectUnauthorized: true,
    ...(node.ca === undefined ? {} : { ca: node.ca }),
    // Bun substitutes this callback for the default name check.
    checkServerIdentity(_name, cert): Error | undefined {
      try {
        const nameError = checkServerIdentity(hostname, cert);
        if (nameError !== undefined) {
          return nameError;
        }
        const spki = new X509Certificate(cert.raw).publicKey.export({
          type: "spki",
          format: "der",
        });
        const pin =
          "SHA256:" + createHash("sha256").update(spki).digest("base64").replace(/=+$/, "");
        if (node.spkiPin !== pin) {
          return new Error("Sandbox TLS pin mismatch");
        }
        approve();
        return undefined;
      } catch {
        return new Error("Sandbox TLS identity unavailable");
      }
    },
  };
}

async function query<T>(
  node: ClientNode,
  procedure: "sandbox.offer" | "sandbox.list",
  input: unknown,
  read: (response: Response) => Promise<T>,
  deadline = deadlineMs,
): Promise<T> {
  const url = new URL(node.endpoint);
  url.pathname += "/" + procedure;
  url.search = "input=" + encodeURIComponent(JSON.stringify(input));
  const identity = { approved: false };
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${node.bearer}` },
      redirect: "error",
      proxy: false,
      keepalive: false,
      verbose: false,
      signal: AbortSignal.timeout(deadline),
      tls: tlsOptions(node, url, () => {
        identity.approved = true;
      }),
    });
    if (!identity.approved) {
      await response.body?.cancel();
      throw new DeferError("transport");
    }
    return await read(response);
  } catch {
    throw new DeferError("transport");
  }
}

export function sandboxOffer(node: ClientNode): Promise<SandboxOffer> {
  const { request, response } = ControlProceduresSchema.shape["sandbox.offer"].shape;
  return query(node, "sandbox.offer", request.parse({}), async (reply) =>
    response.parse(await boundedReply(reply)),
  );
}

export async function sandboxList(node: ClientNode, client: string): Promise<ListResponse> {
  const { request, response } = ControlProceduresSchema.shape["sandbox.list"].shape;
  const leases = await query(node, "sandbox.list", request.parse({ client }), async (reply) =>
    response.parse(await boundedReply(reply)),
  );
  if (leases.some((lease) => lease.client !== client)) {
    throw new DeferError("transport");
  }
  return leases;
}

/** One lease of this client by ID, scanned entry by entry so history length sets no size cap. */
export function sandboxLease(
  node: ClientNode,
  client: string,
  leaseId: string,
): Promise<Lease | undefined> {
  const { request } = ControlProceduresSchema.shape["sandbox.list"].shape;
  return query(
    node,
    "sandbox.list",
    request.parse({ client }),
    async (reply) => await scanLeaseReply(await replyBody(reply), client, leaseId),
    leaseDeadlineMs,
  );
}
