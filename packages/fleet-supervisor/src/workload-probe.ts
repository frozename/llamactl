import { omitUndefined } from "@llamactl/core/object";

import type { CompletionProbeConfig } from "./completion-probe.js";

import { readBoundedText } from "./peer-fetch.js";

export interface WorkloadTarget {
  name: string;
  endpoint: string;
  kind: "ModelHost" | "ModelRun";
  /** Eviction priority (0-100). Lower = evict first. Defaults to 50 when omitted. */
  priority?: number;
  /** Placement policy from the workload manifest. "pinned" prevents migration. */
  placement?: string;
  /** Resolved completion-liveness probe config; present only when the workload opted in. */
  completionProbe?: CompletionProbeConfig;
  /**
   * Declared expected memory for this workload in MiB, sourced from the
   * workload manifest / startup config. Carried through to WorkloadSnapshot so
   * the migration controller can enforce the real memory requirement instead of
   * the 512 MB default.
   */
  expectedMemoryMb?: number;
}

export interface WorkloadProbeOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  priorConsecutiveErrors?: number;
  redirect?: NonNullable<RequestInit["redirect"]>;
  /**
   * The max `created` from this workload's previous successful /v1/models
   * read, when one exists. A read is only trusted as a boot token when it
   * agrees with this value.
   */
  priorCreated?: number | null;
  /**
   * If true, allow probes to non-loopback / non-private targets. Default false
   * (supervisor's expected use case is local + LAN-private workloads only).
   * Set true to opt into probing public hosts (still SSRF-bounded by the
   * fetch URL, but at least intentional).
   */
  allowPublicEndpoints?: boolean;
}

export interface WorkloadProbeResult {
  reachable: boolean;
  healthLatencyMs: number;
  models: string[];
  /**
   * Boot token for cross-node cache invalidation: the served model's `created`
   * from /v1/models, stringified — but only once two consecutive reads agree.
   * llama.cpp-family engines stamp `created` with the request time, so a single
   * read changes on every poll and is meaningless as a boot token; agreement
   * across two reads is the signal that the value is a real start time. null
   * until confirmed (first read, drifting values, unreachable, no /v1/models,
   * or the engine omits `created`).
   */
  revision: string | null;
  /** Raw max `created` from this read; null when unreachable, the endpoint is
   *  invalid, /v1/models fails, or `created` is absent. */
  created: number | null;
  consecutiveErrors: number;
}

// #367: a probe must never buffer an unbounded /v1/models body; the read is
// capped like the peer snapshot read in peer-fetch.ts.
export const WORKLOAD_PROBE_MODELS_MAX_BYTES = 2 * 1024 * 1024;

export class InvalidEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEndpointError";
  }
}

function parseIPv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map(Number);
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  return octets as [number, number, number, number];
}

function isPrivateOrLoopbackIPv4([a, b]: [number, number, number, number]): boolean {
  return (
    a === 127 || // loopback 127.0.0.0/8
    a === 10 || // RFC1918 10.0.0.0/8
    (a === 192 && b === 168) || // RFC1918 192.168.0.0/16
    (a === 172 && b >= 16 && b <= 31) // RFC1918 172.16.0.0/12
  );
}

function ssrfError(host: string): InvalidEndpointError {
  return new InvalidEndpointError(
    `host ${host} not in loopback/RFC1918/.local/.lan — pass allowPublicEndpoints to override`,
  );
}

// Validates an IPv4 literal against link-local and (unless allowPublic) private ranges.
// Numeric checks prevent DNS hostnames like 10.0.0.1.evil.com from bypassing the allowlist.
function assertIPv4Allowed(
  host: string,
  octets: [number, number, number, number],
  allowPublic: boolean,
): void {
  if (octets[0] === 169 && octets[1] === 254) {
    throw new InvalidEndpointError(
      `link-local host ${host} not allowed (likely metadata endpoint)`,
    );
  }
  if (!allowPublic && !isPrivateOrLoopbackIPv4(octets)) {
    throw ssrfError(host);
  }
}

function assertIPv6Allowed(host: string, allowPublic: boolean): void {
  if (host.startsWith("fe80:") || host.startsWith("[fe80:")) {
    throw new InvalidEndpointError(`link-local IPv6 host ${host} not allowed`);
  }
  if (!allowPublic && host !== "::1" && host !== "[::1]") {
    throw ssrfError(host);
  }
}

function assertDnsAllowed(host: string, allowPublic: boolean): void {
  if (allowPublic) return;
  const loopback = host === "localhost" || host.endsWith(".localhost");
  const localDomain =
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".internal");
  if (!loopback && !localDomain) {
    throw ssrfError(host);
  }
}

/**
 * Validates an endpoint URL for SSRF safety. Rejects non-http(s) schemes,
 * link-local (169.254.0.0/16, fe80::/10), unspecified (0.0.0.0, ::),
 * and (unless allowPublic) non-loopback non-private hosts.
 *
 * IP literal hosts are validated numerically against actual address ranges.
 * DNS hostnames are only allowed when they match explicit local forms
 * (localhost, *.localhost, *.local, *.lan, *.home, *.internal) — a hostname
 * that merely starts with '10.' or '192.168.' is not admitted.
 */
export function validateProbeEndpoint(endpoint: string, allowPublic = false): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new InvalidEndpointError(`invalid URL: ${endpoint}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InvalidEndpointError(`unsupported scheme ${url.protocol} (only http/https)`);
  }
  const host = url.hostname.toLowerCase();
  if (host === "0.0.0.0" || host === "::" || host === "[::]") {
    throw new InvalidEndpointError(`unspecified host ${host} not allowed`);
  }
  const ipv4Octets = parseIPv4Octets(host);
  if (ipv4Octets) {
    assertIPv4Allowed(host, ipv4Octets, allowPublic);
  } else if (host.includes(":") || host.startsWith("[")) {
    assertIPv6Allowed(host, allowPublic);
  } else {
    assertDnsAllowed(host, allowPublic);
  }
}

/** Redact userinfo (user:pass@) from a URL for safe logging/journaling. */
export function redactEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
      return url.toString();
    }
    return endpoint;
  } catch {
    return endpoint;
  }
}

interface WorkloadModelsBody {
  data: { id: string; created?: number }[];
}

/**
 * #367: read /v1/models under a hard byte cap. A non-OK response releases its
 * body instead of leaving the transfer running and reads as null; an over-cap or
 * unreadable body throws, which the probe reports as a models fetch failure.
 */
async function readModelsBody(
  endpoint: string,
  fetchFn: typeof globalThis.fetch,
  request: RequestInit,
): Promise<WorkloadModelsBody | null> {
  const modelsRes = await fetchFn(`${endpoint}/v1/models`, request);
  if (!modelsRes.ok) {
    await modelsRes.body?.cancel().catch(() => undefined);
    return null;
  }
  const text = await readBoundedText(modelsRes, WORKLOAD_PROBE_MODELS_MAX_BYTES, "/v1/models body");
  return JSON.parse(text) as WorkloadModelsBody;
}

export async function probeWorkload(
  target: WorkloadTarget,
  opts: WorkloadProbeOptions = {},
): Promise<WorkloadProbeResult> {
  const {
    fetch: fetchFn = globalThis.fetch,
    timeoutMs = 5000,
    priorConsecutiveErrors = 0,
    redirect,
    priorCreated = null,
    allowPublicEndpoints = false,
  } = opts;

  try {
    validateProbeEndpoint(target.endpoint, allowPublicEndpoints);
  } catch (err) {
    if (err instanceof InvalidEndpointError) {
      return {
        reachable: false,
        healthLatencyMs: 0,
        models: [],
        revision: null,
        created: null,
        consecutiveErrors: priorConsecutiveErrors + 1,
      };
    }
    throw err;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  const start = Date.now();
  const request = { signal: controller.signal, ...omitUndefined({ redirect }) };

  try {
    // Both llamactl-agent (since the /healthz alias landed) and raw
    // llama-server expose /health, so a single probe covers both.
    const healthRes = await fetchFn(`${target.endpoint}/health`, request);
    const latency = Date.now() - start;
    // The status is all /health contributes; reading the body would buffer it and
    // discarding without cancelling leaves the transfer running (#367).
    await healthRes.body?.cancel().catch(() => undefined);

    if (!healthRes.ok) {
      clearTimeout(timer);
      return {
        reachable: false,
        healthLatencyMs: latency,
        models: [],
        revision: null,
        created: null,
        consecutiveErrors: priorConsecutiveErrors + 1,
      };
    }

    let models: string[] = [];
    let revision: string | null = null;
    let created: number | null = null;
    try {
      // Reuse the same per-probe timeout budget for /v1/models. A malicious
      // endpoint that returns /health fast then stalls /v1/models would
      // otherwise hang the tick. The controller.signal is the same so the
      // outer timeout aborts both.
      const body = await readModelsBody(target.endpoint, fetchFn, request);
      if (body) {
        models = body.data.map((m) => m.id);
        // A workload serves one server; its model objects share the server's
        // `created`. Take the max, but only trust it as a boot token once two
        // consecutive reads agree: llama.cpp-family engines stamp `created` with
        // the request time, so a lone read changes every poll.
        const maxCreated = body.data.reduce(
          (max, m) => (typeof m.created === "number" && m.created > max ? m.created : max),
          0,
        );
        created = maxCreated > 0 ? maxCreated : null;
        if (maxCreated > 0 && maxCreated === priorCreated) {
          revision = String(maxCreated);
        }
      }
    } catch {
      // models fetch failure does not make the endpoint unreachable
    } finally {
      clearTimeout(timer);
    }

    return {
      reachable: true,
      healthLatencyMs: latency,
      models,
      revision,
      created,
      consecutiveErrors: 0,
    };
  } catch {
    clearTimeout(timer);
    return {
      reachable: false,
      healthLatencyMs: Date.now() - start,
      models: [],
      revision: null,
      created: null,
      consecutiveErrors: priorConsecutiveErrors + 1,
    };
  }
}
