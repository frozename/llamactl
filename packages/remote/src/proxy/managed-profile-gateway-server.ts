// Loopback gateway entrypoint for a production managed-profile fleet profile.
// Rebuilt from the hand-assembled bundle: env parsing, the seat/handoff drain
// guard, owner construction and the Bun.serve fetch order all live here so
// every dependency is injectable for tests.
import { loadConfig, resolveNode, resolveToken } from "@llamactl/core/config/kubeconfig";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

import type { ResidencyApplyProfileResult } from "../residency/apply-profile.js";

import { readPeerText } from "../residency/peer-cold.js";
import { isHandoffTargetClear } from "./handoff-targets.js";
import {
  createManagedProfileDemandGateway,
  type ManagedProfileDemandBinding,
  type ManagedProfileDemandOwner,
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

type IncludedRelay = (request: Request, url: URL) => Promise<Response>;

async function importIncludedRelay(): Promise<IncludedRelay> {
  return (await import("../server/included-relay.js")).relayIncluded;
}

// Stream parity with the production bundle: the ready line goes to stdout
// (console.log there) and every error event to stderr (console.error). The
// launch agent splits the two streams into separate logs.
function stdoutLogLine(line: string): void {
  process.stdout.write(line + "\n");
}

function stderrLogLine(line: string): void {
  console.error(line);
}

export interface ManagedProfileGatewayServerDeps {
  serve: ManagedProfileGatewayServe;
  /** Raw pinned client for an owner; the server wraps it with the handoff guard. */
  ownerFor?: (ownerNodeId: string) => ManagedProfileDemandOwner;
  fetchImpl?: GatewayFetch;
  readPeerTextImpl?: typeof readPeerText;
  loadRelayIncludedImpl?: () => Promise<IncludedRelay>;
  createDemandGatewayImpl?: typeof createManagedProfileDemandGateway;
  readFileImpl?: (path: string) => Promise<string>;
  /** Informational lines (the ready event); defaults to stdout. */
  logLine?: (line: string) => void;
  /** Error events (seats invalid, snapshot write error); defaults to stderr. */
  errorLine?: (line: string) => void;
  /** Interval seam for the shadow snapshot flush cadence. */
  setIntervalImpl?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
}

export interface ManagedProfileGatewayServer {
  fetchLoopback(request: Request, server: ManagedProfileGatewayServeServer): Promise<Response>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type FleetProfileSeats = Record<string, Record<string, string>>;

function parseFleetProfileSeats(value: unknown): FleetProfileSeats {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("InvalidFleetProfileSeats");
  }
  const seats = Object.create(null) as FleetProfileSeats;
  for (const [owner, profiles] of Object.entries(value as Record<string, unknown>)) {
    if (typeof profiles !== "object" || profiles === null || Array.isArray(profiles)) {
      throw new Error("InvalidFleetProfileSeats");
    }
    const ownerSeats = Object.create(null) as Record<string, string>;
    for (const [profile, seat] of Object.entries(profiles as Record<string, unknown>)) {
      if (typeof seat !== "string") throw new Error("InvalidFleetProfileSeats");
      ownerSeats[profile] = seat;
    }
    seats[owner] = ownerSeats;
  }
  return seats;
}

async function readFleetProfileSeats(
  path: string,
  readFile: (path: string) => Promise<string>,
  errorLine: (line: string) => void,
): Promise<FleetProfileSeats> {
  try {
    return parseFleetProfileSeats(JSON.parse(await readFile(path)));
  } catch {
    errorLine(JSON.stringify({ event: "profile_gateway_seats_invalid" }));
    return {};
  }
}

function startSnapshotWriter(
  file: string,
  capture: ReturnType<typeof createManagedProfileParkingCapture>,
  errorLine: (line: string) => void,
  setIntervalImpl: (callback: () => void, ms: number) => ReturnType<typeof setInterval>,
): { writer: ParkingSnapshotWriter; interval: ReturnType<typeof setInterval> } {
  const writer = createParkingSnapshotWriter(file, capture.snapshot, errorLine);
  const interval = setIntervalImpl((): void => {
    void writer.flush();
  }, SHADOW_FLUSH_INTERVAL_MS);
  interval.unref();
  return { writer, interval };
}

const bindingSchema = z.array(
  z.object({
    alias: z.string().min(1),
    ownerNodeId: z.string().min(1),
    profile: z.string().min(1),
    workload: z.string().min(1),
    activationMode: z.enum(["on-demand", "resident-only"]).optional(),
    activationWaitMs: z.number().int().positive().optional(),
  }),
);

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
    const seats = options.getSeats();
    const ownerSeats = Object.hasOwn(seats, owner) ? seats[owner] : undefined;
    const seat =
      ownerSeats !== undefined && Object.hasOwn(ownerSeats, from) ? ownerSeats[from] : undefined;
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
    ...client,
    apply: async (to, from): Promise<ResidencyApplyProfileResult> => {
      if (from && from !== to && !(await handoffsClear(ownerNodeId, from))) {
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

function nonEmptyEnv(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

export async function managedProfileGatewayConfigFromEnv(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => Promise<string> = defaultReadFile,
): Promise<ManagedProfileGatewayServerConfig> {
  // Matches the bundle: an empty snapshot path is set-but-not-absolute and an
  // empty port is Number("") === 0, so both throw rather than fall back.
  const shadowSnapshotPath = env["FLEET_PROFILE_SHADOW_SNAPSHOT"];
  if (shadowSnapshotPath !== undefined && !isAbsolute(shadowSnapshotPath)) {
    throw new Error("InvalidFleetProfileShadowSnapshot");
  }
  const port = Number(env["FLEET_PROFILE_PORT"] ?? "7947");
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 7944) {
    throw new Error("InvalidFleetProfilePort");
  }
  const bindingsPath = env["FLEET_PROFILE_BINDINGS"];
  if (!bindingsPath) throw new Error("MissingFleetProfileBindings");
  const bindings: ManagedProfileDemandBinding[] = bindingSchema
    .parse(JSON.parse(await readFile(bindingsPath)))
    .map(({ activationMode, activationWaitMs, ...binding }) => ({
      ...binding,
      ...(activationMode === undefined ? {} : { activationMode }),
      ...(activationWaitMs === undefined ? {} : { activationWaitMs }),
    }));
  const configPath = env["FLEET_PROFILE_CONFIG"];
  if (!configPath) throw new Error("MissingFleetProfileConfig");
  const seatsPath = nonEmptyEnv(env["FLEET_PROFILE_SEATS"]);
  const penumbraStatePath = nonEmptyEnv(env["FLEET_PROFILE_PENUMBRA_STATE"]);
  const includedRelayFile = nonEmptyEnv(env["LLAMACTL_INCLUDED_RELAY_FILE"]);
  return {
    port,
    bindings,
    configPath,
    ...(seatsPath === undefined ? {} : { seatsPath }),
    ...(penumbraStatePath === undefined ? {} : { penumbraStatePath }),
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
  const loadRelayIncluded = deps.loadRelayIncludedImpl ?? importIncludedRelay;
  const readFile = deps.readFileImpl ?? defaultReadFile;
  const logLine = deps.logLine ?? stdoutLogLine;
  const errorLine = deps.errorLine ?? stderrLogLine;
  const setIntervalImpl =
    deps.setIntervalImpl ??
    ((callback: () => void, ms: number): ReturnType<typeof setInterval> =>
      setInterval(callback, ms));
  const ownerFor = deps.ownerFor ?? defaultOwnerFor(cfg.configPath);

  // The relay reads LLAMACTL_INCLUDED_RELAY_FILE itself, so pass the
  // configured value through; unset keeps the relay's own default.
  if (cfg.includedRelayFile) process.env["LLAMACTL_INCLUDED_RELAY_FILE"] = cfg.includedRelayFile;

  let seats: FleetProfileSeats = {};
  const handoffsClear = createHandoffsClear({
    getSeats: (): FleetProfileSeats => seats,
    ...(cfg.penumbraStatePath === undefined ? {} : { stateDir: cfg.penumbraStatePath }),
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
  const createDemandGateway = deps.createDemandGatewayImpl ?? createManagedProfileDemandGateway;
  const route = createDemandGateway({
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
  let stopPromise: Promise<void> | undefined;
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
      const relayIncluded = await loadRelayIncluded();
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
      seats = await readFleetProfileSeats(cfg.seatsPath, readFile, errorLine);
    }
    if (cfg.shadowSnapshotPath !== undefined && capture !== undefined) {
      ({ writer: shadowWriter, interval: shadowInterval } = startSnapshotWriter(
        cfg.shadowSnapshotPath,
        capture,
        errorLine,
        setIntervalImpl,
      ));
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

  async function stopOnce(): Promise<void> {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (shadowInterval !== undefined) clearInterval(shadowInterval);
    try {
      await server?.stop();
    } catch {
      // Closing the listener must not skip the final snapshot flush.
    }
    try {
      await shadowWriter?.flush();
    } catch {
      // Snapshot publication is fail-open.
    }
  }

  function stop(): Promise<void> {
    stopping = true;
    stopPromise ??= stopOnce().catch((): undefined => undefined);
    return stopPromise;
  }

  return { fetchLoopback, start, stop };
}
