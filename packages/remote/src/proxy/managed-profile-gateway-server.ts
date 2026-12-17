// Loopback gateway entrypoint for a production managed-profile fleet profile.
// Rebuilt from the hand-assembled bundle: env parsing, the seat/handoff drain
// guard, owner construction and the Bun.serve fetch order all live here so
// every dependency is injectable for tests.
import { loadConfig, resolveNode, resolveToken } from "@llamactl/core/config/kubeconfig";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

import type { ResidencyApplyProfileResult } from "../residency/apply-profile.js";

import { readPeerText } from "../residency/peer-cold.js";
import { relayIncluded as defaultRelayIncluded } from "../server/included-relay.js";
import {
  createManagedProfileDemandGateway,
  type ManagedProfileDemandBinding,
  type ManagedProfileDemandOwner,
  type ManagedProfileDemandState,
} from "./managed-profile-demand-gateway.js";
import { createPinnedManagedProfileDemandOwner } from "./managed-profile-demand-owner.js";
import {
  createManagedProfileParkingCapture,
  createParkingSnapshotWriter,
  type ParkingSnapshotWriter,
} from "./managed-profile-parking-capture.js";

const SHADOW_FLUSH_INTERVAL_MS = 5_000;
const SHADOW_CAPTURE_CAPACITY = 1024;
const HANDOFFS_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
const HANDOFFS_TIMEOUT_MS = 2_500;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const INCLUDED_TIMEOUT_SECONDS = 105;
const ROUTE_TIMEOUT_SECONDS = 960;
// Fail-closed default: the seats file is optional, but a missing (or
// unreadable) file leaves an empty map, so handoffsClear is false for every
// profile and a migrate-away apply is refused busy until the operator
// provides the file. That matches today's behaviour for any profile absent
// from the bundle's hard-coded seats map.
const DEFAULT_FALLBACK_BASE = "http://127.0.0.1:17951";

export interface ManagedProfileGatewayServerConfig {
  port: number;
  bindings: readonly ManagedProfileDemandBinding[];
  configPath: string;
  /** JSON seats map `{ ownerNodeId: { profile: seatId } }`; unset means fail-closed. */
  seatsPath?: string;
  penumbraStatePath?: string;
  shadowSnapshotPath?: string;
  fallbackBaseUrl?: string;
  includedRelayFile?: string;
}

export interface ManagedProfileGatewayServeServer {
  timeout(request: Request, seconds: number): void;
}
export interface ManagedProfileGatewayServerHandle {
  stop(): void | Promise<void>;
}
export type ManagedProfileGatewayServe = (options: {
  hostname: string;
  port: number;
  maxRequestBodySize: number;
  idleTimeout: number;
  fetch(request: Request, server: ManagedProfileGatewayServeServer): Response | Promise<Response>;
}) => ManagedProfileGatewayServerHandle;

/** Bun's `fetch` allows sync returns and extra statics; stubs only need the call shape. */
export type GatewayFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Response | Promise<Response>;

export interface ManagedProfileGatewayServerDeps {
  serve: ManagedProfileGatewayServe;
  /** Raw pinned client for an owner; the server wraps it with the handoff guard. */
  ownerFor?: (ownerNodeId: string) => ManagedProfileDemandOwner;
  fetchImpl?: GatewayFetch;
  readPeerTextImpl?: typeof readPeerText;
  relayIncludedImpl?: (request: Request, url: URL) => Promise<Response>;
  readFileImpl?: (path: string) => Promise<string>;
  logLine?: (line: string) => void;
}

export interface ManagedProfileGatewayServer {
  fetchLoopback(request: Request, server: ManagedProfileGatewayServeServer): Promise<Response>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type FleetProfileSeats = Record<string, Record<string, string>>;

const seatsSchema = z.record(z.string(), z.record(z.string(), z.string()));
const bindingSchema = z
  .array(
    z.object({
      alias: z.string().min(1),
      ownerNodeId: z.string().min(1),
      profile: z.string().min(1),
      workload: z.string().min(1),
      activationMode: z.enum(["on-demand", "resident-only"]).optional(),
      activationWaitMs: z.number().int().positive().optional(),
    }),
  )
  .min(1);

/**
 * Minimal drain check for the daemon's `GET /handoffs` payload: a seat is not
 * clear while any handoff row still targeting it is in an active status. The
 * query already filters, so a row of any other status still blocks
 * (fail-closed) and a malformed payload throws, which the caller turns into
 * false.
 */
export function isHandoffTargetClear(payload: unknown, seat: string): boolean {
  const activeStatuses = new Set(["pending", "approved", "redirected", "dispatched"]);
  const parsed = z
    .object({
      handoffs: z.array(z.object({ to_agent: z.string(), status: z.string() })),
    })
    .parse(payload);
  return !parsed.handoffs.some((row) => activeStatuses.has(row.status) && row.to_agent === seat);
}

export interface HandoffsClearOptions {
  /** Read at call time, so a seats file loaded after construction still counts. */
  getSeats(): FleetProfileSeats;
  stateDir?: string;
  fetchImpl: GatewayFetch;
  readFile: (path: string) => Promise<string>;
  readPeerTextImpl?: typeof readPeerText;
}

export function createHandoffsClear(
  options: HandoffsClearOptions,
): (owner: string, from: string) => Promise<boolean> {
  return async (owner: string, from: string): Promise<boolean> => {
    const seat = options.getSeats()[owner]?.[from];
    if (seat === undefined || seat === "") return false;
    try {
      const stateDir = options.stateDir;
      if (stateDir === undefined) return false;
      const port = Number((await options.readFile(join(stateDir, "port"))).trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
      const token = (await options.readFile(join(stateDir, "token"))).trim();
      if (token === "") return false;
      const url = new URL("/handoffs", "http://127.0.0.1:" + String(port));
      url.search = new URLSearchParams({ status: "approved,redirected,dispatched" }).toString();
      const signal = AbortSignal.timeout(HANDOFFS_TIMEOUT_MS);
      const response = await options.fetchImpl(url, {
        headers: { authorization: "Bearer " + token },
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }
      const readPeer = options.readPeerTextImpl ?? readPeerText;
      const body = await readPeer(response, HANDOFFS_BODY_LIMIT_BYTES, signal);
      return body !== undefined && isHandoffTargetClear(JSON.parse(body), seat);
    } catch {
      return false;
    }
  };
}

function buildGuardedOwners(
  bindings: readonly ManagedProfileDemandBinding[],
  ownerFor: (ownerNodeId: string) => ManagedProfileDemandOwner,
  handoffsClear: (owner: string, from: string) => Promise<boolean>,
): Map<string, ManagedProfileDemandOwner> {
  const owners = new Map<string, ManagedProfileDemandOwner>();
  for (const binding of bindings) {
    if (owners.has(binding.ownerNodeId)) continue;
    owners.set(
      binding.ownerNodeId,
      createHandoffGuardedOwner(ownerFor(binding.ownerNodeId), binding.ownerNodeId, handoffsClear),
    );
  }
  return owners;
}

function emitReady(logLine: (line: string) => void, cfg: ManagedProfileGatewayServerConfig): void {
  logLine(
    JSON.stringify({
      event: "profile_gateway_ready",
      port: cfg.port,
      profiles: cfg.bindings.map((binding) => ({
        alias: binding.alias,
        ownerNodeId: binding.ownerNodeId,
        profile: binding.profile,
      })),
    }),
  );
}

function buildFallback(
  fetchImpl: GatewayFetch,
  baseUrl: string,
): (request: Request) => Promise<Response> {
  const privateBase = new URL(baseUrl);
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    return await fetchImpl(new URL(url.pathname + url.search, privateBase), request);
  };
}

/** Refuses a migrate-away apply while the incumbent seat's handoff drain is unsettled. */
export function createHandoffGuardedOwner(
  client: ManagedProfileDemandOwner,
  ownerNodeId: string,
  handoffsClear: (owner: string, from: string) => Promise<boolean>,
): ManagedProfileDemandOwner {
  return {
    readState: (signal): Promise<ManagedProfileDemandState | undefined> => client.readState(signal),
    hasServingModel: (alias, signal): Promise<boolean> => client.hasServingModel(alias, signal),
    chat: (req): Promise<Response> => client.chat(req),
    apply: async (to, from): Promise<ResidencyApplyProfileResult> => {
      if (from !== undefined && from !== to && !(await handoffsClear(ownerNodeId, from))) {
        return {
          ok: false,
          dryRun: false,
          outcome: "busy",
          node: ownerNodeId,
          from,
          to,
          steps: [],
          deferred: [],
          refusal: {
            reason: "NodeBusy",
            detail: "incumbent handoff drain has not settled",
            retryAfterMs: 2000,
          },
        };
      }
      return await client.apply(to, from);
    },
  };
}

const defaultReadFile = async (path: string): Promise<string> => await Bun.file(path).text();

function defaultOwnerFor(configPath: string): (ownerNodeId: string) => ManagedProfileDemandOwner {
  return (ownerNodeId: string): ManagedProfileDemandOwner => {
    const config = loadConfig(configPath);
    const { node, user } = resolveNode(config, ownerNodeId);
    return createPinnedManagedProfileDemandOwner(node, resolveToken(user));
  };
}

export async function managedProfileGatewayConfigFromEnv(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => Promise<string> = defaultReadFile,
): Promise<ManagedProfileGatewayServerConfig> {
  const port = Number(env["FLEET_PROFILE_PORT"] ?? "7947");
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 7944) {
    throw new Error("InvalidFleetProfilePort");
  }
  const bindingsPath = env["FLEET_PROFILE_BINDINGS"];
  if (!bindingsPath) throw new Error("MissingFleetProfileBindings");
  const bindings = bindingSchema.parse(JSON.parse(await readFile(bindingsPath)));
  const configPath = env["FLEET_PROFILE_CONFIG"];
  if (!configPath) throw new Error("MissingFleetProfileConfig");
  const shadowSnapshotPath = env["FLEET_PROFILE_SHADOW_SNAPSHOT"];
  if (shadowSnapshotPath !== undefined && !isAbsolute(shadowSnapshotPath)) {
    throw new Error("InvalidFleetProfileShadowSnapshot");
  }
  const seatsPath = env["FLEET_PROFILE_SEATS"];
  const includedRelayFile = env["LLAMACTL_INCLUDED_RELAY_FILE"];
  return {
    port,
    bindings,
    configPath,
    ...(seatsPath === undefined ? {} : { seatsPath }),
    ...(env["FLEET_PROFILE_PENUMBRA_STATE"] === undefined
      ? {}
      : { penumbraStatePath: env["FLEET_PROFILE_PENUMBRA_STATE"] }),
    ...(shadowSnapshotPath === undefined ? {} : { shadowSnapshotPath }),
    ...(includedRelayFile === undefined ? {} : { includedRelayFile }),
  };
}

export function createManagedProfileGatewayServer(
  cfg: ManagedProfileGatewayServerConfig,
  deps: ManagedProfileGatewayServerDeps,
): ManagedProfileGatewayServer {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const readPeerTextImpl = deps.readPeerTextImpl ?? readPeerText;
  const relayIncluded = deps.relayIncludedImpl ?? defaultRelayIncluded;
  const readFile = deps.readFileImpl ?? defaultReadFile;
  const logLine =
    deps.logLine ??
    ((line: string): void => {
      process.stdout.write(line + "\n");
    });
  const ownerFor = deps.ownerFor ?? defaultOwnerFor(cfg.configPath);

  // The relay reads LLAMACTL_INCLUDED_RELAY_FILE itself, so pass the
  // configured value through; unset keeps the relay's own default.
  if (cfg.includedRelayFile !== undefined)
    process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = cfg.includedRelayFile;

  let seats: FleetProfileSeats = {};
  const handoffsClear = createHandoffsClear({
    getSeats: (): FleetProfileSeats => seats,
    stateDir: cfg.penumbraStatePath,
    fetchImpl,
    readFile,
    readPeerTextImpl,
  });
  const owners = buildGuardedOwners(cfg.bindings, ownerFor, handoffsClear);
  const fallback = buildFallback(fetchImpl, cfg.fallbackBaseUrl ?? DEFAULT_FALLBACK_BASE);

  const capture =
    cfg.shadowSnapshotPath === undefined
      ? undefined
      : createManagedProfileParkingCapture(SHADOW_CAPTURE_CAPACITY);
  const route = createManagedProfileDemandGateway({
    bindings: cfg.bindings,
    ownerFor: (ownerNodeId: string) => owners.get(ownerNodeId),
    fallback,
    ...(capture === undefined ? {} : { observeParking: capture.observeParking }),
    limits: {
      maxBodyBytes: MAX_BODY_BYTES,
      maxWaitingPerOwner: 8,
      waitMs: 120_000,
      busyRetryWaitMs: 240_000,
    },
  });

  let shadowWriter: ParkingSnapshotWriter | undefined;
  let shadowInterval: ReturnType<typeof setInterval> | undefined;
  let server: ManagedProfileGatewayServerHandle | undefined;
  let stopping = false;
  const onSignal = (): void => {
    void stop();
  };

  async function fetchLoopback(
    request: Request,
    served: ManagedProfileGatewayServeServer,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json(
        { status: stopping ? "stopping" : "ok", bindings: cfg.bindings.length },
        { status: stopping ? 503 : 200 },
      );
    }
    if (stopping) return Response.json({ error: { code: "gateway_stopping" } }, { status: 503 });
    if (url.pathname.startsWith("/included/")) {
      served.timeout(request, INCLUDED_TIMEOUT_SECONDS);
      return await relayIncluded(request, url);
    }
    if (!url.pathname.startsWith("/v1/")) return new Response(null, { status: 404 });
    served.timeout(request, ROUTE_TIMEOUT_SECONDS);
    try {
      return await route(request);
    } catch {
      return Response.json({ error: { code: "gateway_upstream_unavailable" } }, { status: 502 });
    }
  }

  async function start(): Promise<void> {
    if (cfg.seatsPath !== undefined) {
      try {
        seats = seatsSchema.parse(JSON.parse(await readFile(cfg.seatsPath)));
      } catch {
        // Fail-closed: an unreadable seats file behaves like a missing one.
        seats = {};
      }
    }
    if (cfg.shadowSnapshotPath !== undefined && capture !== undefined) {
      shadowWriter = createParkingSnapshotWriter(cfg.shadowSnapshotPath, capture.snapshot);
      const interval = setInterval((): void => {
        shadowWriter?.flush();
      }, SHADOW_FLUSH_INTERVAL_MS);
      interval.unref();
      shadowInterval = interval;
    }
    server = deps.serve({
      hostname: "127.0.0.1",
      port: cfg.port,
      maxRequestBodySize: MAX_BODY_BYTES,
      idleTimeout: 60,
      fetch: (request, served): Promise<Response> => fetchLoopback(request, served),
    });
    emitReady(logLine, cfg);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (shadowInterval !== undefined) clearInterval(shadowInterval);
    await server?.stop();
    shadowWriter?.flush();
  }

  return { fetchLoopback, start, stop };
}
