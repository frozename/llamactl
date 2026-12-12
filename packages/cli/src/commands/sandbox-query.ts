import { ControlProceduresSchema, type ListResponse, type SandboxOffer } from "@cell/contract";
import { type ClientNode, decodeWireJson, DeferError } from "@cell/sdk";
import { createHash, X509Certificate } from "node:crypto";
import { checkServerIdentity } from "node:tls";
import { z } from "zod";

declare global {
  // Bun 1.4.3 accepts false to disable environment proxies. The pinned types omit it.
  function fetch(
    input: string | URL | Request,
    init?: BunFetchRequestInit | (Omit<BunFetchRequestInit, "proxy"> & { proxy: false }),
  ): Promise<Response>;
}

const reply = z.strictObject({ result: z.strictObject({ data: z.unknown() }) });
const deadlineMs = 5000;
const maxBytes = 1024 * 1024;

async function boundedReply(response: Response): Promise<unknown> {
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new DeferError("transport");
  }
  const reader = response.body.getReader();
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
  schema: { parse(value: unknown): T },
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
      signal: AbortSignal.timeout(deadlineMs),
      tls: tlsOptions(node, url, () => {
        identity.approved = true;
      }),
    });
    if (!identity.approved) {
      await response.body?.cancel();
      throw new DeferError("transport");
    }
    return schema.parse(await boundedReply(response));
  } catch {
    throw new DeferError("transport");
  }
}

export function sandboxOffer(node: ClientNode): Promise<SandboxOffer> {
  const { request, response } = ControlProceduresSchema.shape["sandbox.offer"].shape;
  return query(node, "sandbox.offer", request.parse({}), response);
}

export async function sandboxList(node: ClientNode, client: string): Promise<ListResponse> {
  const { request, response } = ControlProceduresSchema.shape["sandbox.list"].shape;
  const leases = await query(node, "sandbox.list", request.parse({ client }), response);
  if (leases.some((lease) => lease.client !== client)) {
    throw new DeferError("transport");
  }
  return leases;
}
