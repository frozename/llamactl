import type { SandboxSettings } from "@llamactl/core/config/agent-sandbox-config";

import { TRPCError } from "@trpc/server";

import type { StartAgentOptions } from "./serve.js";

import { bearerHashMatches, hashToken } from "./auth.js";
import { privilegedCredentialHashes } from "./peer-cold-mount.js";

export const SANDBOX_TOKEN_PREFIX = "ll_sbx_";
export const SANDBOX_OPERATOR_PROCEDURES = new Set([
  "sandbox.drain",
  "sandbox.list",
  "sandbox.operatorOffer",
]);
export const SANDBOX_CLAIM_PROCEDURES = new Set([
  "sandbox.acquire",
  "sandbox.renew",
  "sandbox.release",
]);

export type SandboxClientClaims = {
  readonly clientId: string;
  readonly priorityCap: number;
  readonly maintenance: boolean;
};

export interface SandboxRequestContext {
  sandboxClaims?: SandboxClientClaims;
}

type SandboxClients = Extract<SandboxSettings, { enabled: true }>["clients"];

function decodeElements(path: string): string[] | null {
  try {
    return decodeURIComponent(path).split(",");
  } catch {
    return null;
  }
}

export function trpcPathElements(pathname: string, endpoint: string): string[] | null {
  if (!pathname.startsWith(`${endpoint}/`)) return null;
  return decodeElements(pathname.slice(endpoint.length + 1));
}

export function sandboxPathElements(pathname: string, endpoint: string): string[] | null {
  const elements = trpcPathElements(pathname, endpoint);
  return elements?.every((element) => /^sandbox\.[A-Za-z][A-Za-z0-9]*$/.test(element))
    ? elements
    : null;
}

export function sandboxOnly(pathname: string, endpoint: string): boolean {
  return sandboxPathElements(pathname, endpoint) !== null;
}

function trimSlashes(path: string): string {
  const withoutLeading = path.startsWith("/") ? path.slice(1) : path;
  return withoutLeading.endsWith("/") ? withoutLeading.slice(0, -1) : withoutLeading;
}

export function trpcServedElements(pathname: string, endpoint: string): string[] | null {
  if (!pathname.startsWith(endpoint)) return null;
  // The fetch adapter slices off the endpoint even without a separating slash.
  return decodeElements(trimSlashes(trimSlashes(pathname).slice(trimSlashes(endpoint).length)));
}

function stripSlashes(element: string): string {
  return element.replace(/^\/+/, "").replace(/\/+$/, "");
}

export function touchesSandbox(element: string): boolean {
  const name = stripSlashes(element);
  return name === "sandbox" || name.startsWith("sandbox.");
}

export function operatorSandboxRefused(pathname: string, endpoint: string): boolean {
  return (
    trpcServedElements(pathname, endpoint)?.some(
      (element) =>
        touchesSandbox(element) && !SANDBOX_OPERATOR_PROCEDURES.has(stripSlashes(element)),
    ) ?? false
  );
}

export function operatorMethodRefused(method: string): boolean {
  return touchesSandbox(method) && !SANDBOX_OPERATOR_PROCEDURES.has(method);
}

export function sandboxClientFor(
  token: string,
  clients: SandboxClients,
): SandboxClientClaims | null {
  if (!token.startsWith(SANDBOX_TOKEN_PREFIX)) return null;
  let match: SandboxClientClaims | null = null;
  for (const client of clients) {
    if (bearerHashMatches(token, client.tokenHash) && match === null) {
      match = {
        clientId: client.id,
        priorityCap: client.priorityCap,
        maintenance: client.maintenance,
      };
    }
  }
  return match;
}

export function liveSandboxClients(
  settings: SandboxSettings,
  liveHashes: Iterable<string>,
): SandboxClients {
  if (!settings.enabled) return [];
  const hashes = new Set(liveHashes);
  return settings.clients.some(({ tokenHash }) => hashes.has(tokenHash)) ? [] : settings.clients;
}

export function sandboxLiveHashes(opts: StartAgentOptions): Set<string> {
  const hashes = privilegedCredentialHashes(opts);
  for (const binding of opts.workerRpc?.settings()?.serviceCredentials ?? []) {
    if (binding.tunnelKey !== undefined) hashes.add(binding.tunnelKey);
  }
  for (const credential of opts.managedPeerColdCredentials ?? []) {
    hashes.add(credential.tokenHash);
  }
  if (opts.tunnelDial !== undefined) hashes.add(hashToken(opts.tunnelDial.bearer));
  return hashes;
}

export function requireSandboxClaims(ctx: SandboxRequestContext): SandboxClientClaims {
  if (ctx.sandboxClaims === undefined) throw new TRPCError({ code: "UNAUTHORIZED" });
  return ctx.sandboxClaims;
}
