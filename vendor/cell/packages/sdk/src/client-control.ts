import { ControlProceduresSchema, type DeferReason } from "@cell/contract";
import { createHash, X509Certificate } from "node:crypto";
import { checkServerIdentity } from "node:tls";

import type { ClientNode, TransportTiming } from "./client-dependencies.js";

import { DeferError, type RunClientDependencies } from "./client-api.js";
import { maxLineBytes, readCapped } from "./client-stream.js";
import { decodeWireJson } from "./json.js";

type Procedures = typeof ControlProceduresSchema.shape;
type Mutation = "sandbox.acquire" | "sandbox.renew" | "sandbox.release";
type Control = RunClientDependencies["control"];

function endpointUrl(endpoint: string, procedure: Mutation): URL {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new DeferError("transport");
  }
  url.pathname = url.pathname.replace(/\/$/, "") + "/" + procedure;
  return url;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function errorReason(value: unknown): DeferReason {
  const { message, code: numericCode, data } = record(value) ?? {};
  if (typeof message !== "string" || typeof numericCode !== "number") return "transport";
  const { code } = record(data) ?? {};
  if (code === "NOT_FOUND") return "ContractMismatch";
  if (code === "UNAUTHORIZED" || code === "FORBIDDEN" || code === "BAD_REQUEST") {
    return "client_error";
  }
  return "transport";
}

async function responseData(response: Response): Promise<unknown> {
  if (response.body === null) throw new DeferError("transport");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    await readCapped(response.body, maxLineBytes),
  );
  const envelope = record(decodeWireJson(text));
  if (envelope === undefined) throw new DeferError("transport");
  if ("error" in envelope) {
    throw new DeferError("result" in envelope ? "transport" : errorReason(envelope["error"]));
  }
  const result = record(envelope["result"]);
  if (!response.ok || result === undefined || !("data" in result)) {
    throw new DeferError("transport");
  }
  return result["data"];
}

function pinnedTls(node: ClientNode, url: URL, approved: () => void): BunFetchRequestInitTLS {
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return {
    rejectUnauthorized: true,
    ...(node.ca === undefined ? {} : { ca: node.ca }),
    // Bun runs this on the request's connection before writing any HTTP bytes.
    // It replaces the default hostname check, so retain that check alongside the pin.
    checkServerIdentity(_name, cert): Error | undefined {
      try {
        const nameFailure = checkServerIdentity(hostname, cert);
        if (nameFailure !== undefined) return nameFailure;
        const spki = new X509Certificate(cert.raw).publicKey.export({
          format: "der",
          type: "spki",
        });
        const pin =
          "SHA256:" + createHash("sha256").update(spki).digest("base64").replace(/=+$/, "");
        if (pin !== node.spkiPin) return new Error("TLS pin mismatch");
        approved();
        return undefined;
      } catch {
        return new Error("TLS identity unavailable");
      }
    },
  };
}

async function post(
  node: ClientNode,
  procedure: Mutation,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  if (!/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(node.spkiPin)) {
    throw new DeferError("transport");
  }
  const url = endpointUrl(node.endpoint, procedure);
  const identity = { approved: false };
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${node.bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    proxy: false,
    keepalive: false,
    verbose: false,
    signal: AbortSignal.timeout(timeoutMs),
    tls: pinnedTls(node, url, () => {
      identity.approved = true;
    }),
  });
  if (!identity.approved) {
    await response.body?.cancel();
    throw new DeferError("transport");
  }
  return await responseData(response);
}

async function call<T>(
  node: ClientNode,
  procedure: Mutation,
  request: unknown,
  response: { parse(input: unknown): T },
  timeoutMs: number,
): Promise<T> {
  try {
    return response.parse(await post(node, procedure, request, timeoutMs));
  } catch (error: unknown) {
    if (error instanceof DeferError) throw error;
    throw new DeferError("transport");
  }
}

function checked(
  schema: { safeParse(input: unknown): { success: boolean } },
  request: unknown,
): void {
  if (!schema.safeParse(request).success) throw new DeferError("client_error");
}

export function createControl(
  node: ClientNode,
  {
    controlTimeoutMs,
    acquireSlackMs,
  }: Pick<TransportTiming, "controlTimeoutMs" | "acquireSlackMs">,
): RunClientDependencies["control"] {
  const schemas: Procedures = ControlProceduresSchema.shape;
  return {
    async acquire(request): ReturnType<Control["acquire"]> {
      const { request: input, response } = schemas["sandbox.acquire"].shape;
      checked(input, request);
      return await call(
        node,
        "sandbox.acquire",
        request,
        response,
        request.waitMs + acquireSlackMs,
      );
    },
    async renew(request): ReturnType<Control["renew"]> {
      const { request: input, response } = schemas["sandbox.renew"].shape;
      checked(input, request);
      return await call(node, "sandbox.renew", request, response, controlTimeoutMs);
    },
    async release(request): ReturnType<Control["release"]> {
      const { request: input, response } = schemas["sandbox.release"].shape;
      checked(input, request);
      await call(node, "sandbox.release", request, response, controlTimeoutMs);
    },
  };
}
