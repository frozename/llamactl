import type { ModelInfo, ModelListResponse } from "@novaproto/contracts";
import type { ReadableStreamDefaultReader } from "node:stream/web";

import { homedir } from "node:os";
import { basename, join } from "node:path";

import type { AnthropicMessagesRequest } from "./anthropic/types.js";
import type { ModelHostReadiness } from "./engines/types.js";
import type { ResponsesApiRequest } from "./responses/index.js";
import type { ResolvedEnv } from "./types.js";
import type { WorkloadKey } from "./workloadRuntime.js";

import {
  AnthropicTranslationError,
  translateAnthropicRequest,
} from "./anthropic/translateRequest.js";
import { translateOpenAIResponse } from "./anthropic/translateResponse.js";
import { translateOpenAIStreamToAnthropic } from "./anthropic/translateStream.js";
import { boundaryNaiveBytePrefixSha, canonicalRequestSha } from "./cache-identity/canonical.js";
import { listCatalog } from "./catalog.js";
import { defaultConfigPath } from "./config/kubeconfig.js";
import { listPeers, type PeerNode } from "./config/peers.js";
import { LOCAL_NODE_NAME } from "./config/schema.js";
import { ctxForModel } from "./ctx.js";
import { carryLibosmosAnthropicThinkingDisabled } from "./engines/libosmos-thinking.js";
import { clampLibosmosTokenCaps } from "./engines/libosmos-token-cap.js";
import { sanitizeLibosmosGreedyBody } from "./engines/libosmos.js";
import { checkServingReadiness } from "./engines/lifecycle.js";
import { readModelHostState } from "./engines/state.js";
import { resolveEnv } from "./env.js";
import {
  EXT_FLAG_SESSION_TITLE,
  EXT_FLAG_TOOL_MAP,
  KvRegistry,
  type KvStorage,
  type KvTrailer,
  kvWorkloadBudgetBytes,
  longestPrefixLookup,
  openKvStorage,
  parseAbsoluteSlotSavePath,
  readTrailer,
  readWorkloadEpoch,
  runEvictionIfOverBudget,
  SlotAllocator,
  sweepOrphanSlotFiles,
  UpstreamSlotClient,
  writeTrailer,
} from "./kvstore/index.js";
import { omitUndefined } from "./object.js";
import { qualificationOverridesFileFor } from "./qualification/overrides.js";
import {
  type ColdPinQueueProbe,
  type ColdPinQueueProbeConfig,
  probeColdPinQueue,
} from "./residency/cold-pin-admission.js";
import {
  type ColdEngineDispatch,
  type ColdEngineForwarder,
  getLocalEngineForwarder,
  type LocalEngineForwarder,
  type LocalEngineRequest,
  selectLocalEngineReadiness,
  withLocalEngineBody,
} from "./residency/engine-forwarder.js";
import {
  bindLeaseToBody,
  getResidencyLeaseRegistry,
  type Lease,
  type ResidencyLeases,
} from "./residency/leases.js";
import { hasManagedRuntimeMarker } from "./residency/managed-runtime.js";
import { currentSessionRefcounts, type SessionRefcounts } from "./residency/sessions.js";
import {
  isDeterministic,
  openResponseCacheStorage,
  type ResponseCacheEntry,
  ResponseCacheRegistry,
  type ResponseCacheStorage,
  runResponseCacheEvictionIfOverBudget,
} from "./responsecache/index.js";
import {
  ResponsesTranslationError,
  translateChatCompletionToResponses,
  translateResponsesRequest,
} from "./responses/index.js";
import {
  type CapabilityRejection,
  checkRouteCapabilities,
  deriveRequestFeatures,
  type InferenceOperation,
  type IngressProtocol,
  isDegradedRoute,
  isExperimentalRoute,
  legacyQualificationTier,
  proxyCapabilitiesForEngine,
  type QualificationStage,
} from "./routing/capabilities.js";
import {
  type DeclaredModelEntryV1,
  DeclaredModelEntryV1Schema,
  type DeclaredModelState,
  isDeclaredStaleReason,
} from "./routing/catalog.js";
import { mkdirSync, readdirSync, statSync } from "./safe-fs.js";
import { endpoint as llamaEndpoint, readServerPid, readServerState } from "./server.js";
import * as workloadRuntime from "./workloadRuntime.js";

const anthropicStreamCompletionByResponse = new WeakMap<Response, Promise<boolean>>();

/** Per-request budget for the `/v1/models` readiness gate (#220). */
export const SERVING_MODELS_PROBE_TIMEOUT_MS = 1_000;

/** Verdict TTL for the chat-routing serving-readiness gate (#280 DF-07). */
export const SERVING_ROUTE_READINESS_TTL_MS = 2_000;

// Winning LOCAL route per model id, keyed by the cached models response it was
// built from (#220). Lets the async serving gate re-probe declared hosts
// without recomputing the route map or mutating the cache.
const servingModelWinners = new WeakMap<
  OpenAIModelListResponse,
  Map<string, workloadRuntime.LocalRoute>
>();

// Bounds the bytes buffered while reading a JSON body, enforced on the declared content-length and on the running byte count (#367).
const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;
// #520: exported because the unified proxy reads the same header when it picks an executor.
export const SESSION_HEADER = "x-llamactl-session";
const MAX_SESSION_ID_LENGTH = 128;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

/**
 * OpenAI-compatible gateway in front of the local llama-server.
 * Any `/v1/*` request (except `/v1/models`) is forwarded transparently
 * to the llama-server that the agent is tracking, streaming body and
 * headers in both directions. Callers can point any OpenAI SDK at the
 * agent's URL + bearer token and get llama.cpp's built-in OpenAI
 * response shape back unchanged.
 *
 * `listOpenAIModels` returns `nova.ModelListResponse` — the
 * canonical shape every AI provider in this family publishes —
 * widened with an `unavailable` sibling array (#280 D-2) listing
 * catalog rows whose availability is declared unavailable, and a
 * `declared` sibling array (#280 DF-07) listing non-ready declared
 * model entries. `listOpenAIModels` always computes both siblings, but
 * the /v1/models HTTP surface emits only `.data` by default; it widens
 * the body with `declared`/`unavailable` only when the caller opts in
 * with `?include=declared` — see `projectModelsResponseBody`.
 *
 * JSON requests can route by request-body `model` across live
 * workloads on the node. When no model matches, or the body is not
 * parseable JSON, the proxy falls back to the node's default endpoint
 * for back-compat. An exact pin of a declared-unavailable catalog row
 * is instead answered with a typed `model_unavailable` 503 (#280 D-2),
 * and an exact pin of a declared-but-not-loaded model entry with a
 * typed `model_not_loaded`/`model_unavailable` 503 (#280 DF-07) —
 * both ahead of the `model_not_routed` 404 and the default-endpoint
 * fallthrough.
 */

/** A catalog row declared unavailable, surfaced under `unavailable`
 *  in listOpenAIModels (#280 D-2). Never routable; `reason` carries
 *  the catalog's availability reason. */
export interface UnavailableModelInfo {
  id: string;
  object: "model";
  created: 0;
  owned_by: "llamactl-catalog";
  catalogId: string;
  status: "unavailable";
  reason: string;
  qualification?: { stage: QualificationStage };
  routable: false;
}

/** A declared-but-not-ready model entry surfaced under `declared` in
 *  listOpenAIModels (#280 DF-07). Never routable; `status` carries the
 *  declared state and `auto_load_eligible` whether a load may be
 *  scheduled for it. */
export interface DeclaredModelInfo {
  id: string;
  object: "model";
  created: 0;
  owned_by: "llamactl-declared";
  workload: string;
  kind: "ModelRun" | "ModelHost";
  status: DeclaredModelState;
  auto_load_eligible: boolean;
  routable: false;
  reason?: string;
  /** #518: routing stage experimental, pins applied; report-only. */
  experimental?: true;
  /** #518: routing stage degraded (pins applied), never alongside experimental; report-only. */
  degraded?: true;
}

export type OpenAIModelListResponse = ModelListResponse & {
  unavailable: UnavailableModelInfo[];
  declared: DeclaredModelInfo[];
};

/**
 * List the models this agent currently exposes. For now that's the
 * single llama-server that's running (identified by its rel), or an
 * empty list when nothing is tracked.
 */
export function listOpenAIModels(resolved?: ResolvedEnv): OpenAIModelListResponse;
export function listOpenAIModels(key: WorkloadKey, resolved?: ResolvedEnv): ModelListResponse;
export function listOpenAIModels(
  keyOrResolved: WorkloadKey | ResolvedEnv = resolveEnv(),
  resolved: ResolvedEnv = resolveEnv(),
): ModelListResponse | OpenAIModelListResponse {
  if ("name" in keyOrResolved) {
    const key = keyOrResolved;
    const state = readServerState(key, resolved);
    const pid = readServerPid(key, resolved);
    const data: ModelInfo[] = [];
    if (state && pid !== null) {
      data.push({
        id: state.rel,
        object: "model",
        created: Math.floor(new Date(state.startedAt).getTime() / 1000),
        owned_by: "llamactl-agent",
        capabilities: ["chat"],
      });
    }
    return { object: "list", data };
  }

  // `declared` is computed outside the models-response cache on every
  // call so source mutations are observed without re-registering; the
  // cached object itself is never mutated.
  const base = getCachedModelsResponse(keyOrResolved);
  return { ...base, declared: declaredModelInfos(keyOrResolved, base) };
}

/**
 * Projects the models response onto the `/v1/models` HTTP body. The
 * default body is the standard `{object,data}` shape; the
 * `?include=declared` opt-in (#280 DF-07) widens it with the `declared`
 * and `unavailable` sibling arrays. Keeping the projection beside the
 * response it reads is what lets the opt-in shape be pinned without a
 * live agent.
 */
export function projectModelsResponseBody(
  full: OpenAIModelListResponse,
  includeDeclared: boolean,
): {
  object: "list";
  data: ModelInfo[];
  declared?: DeclaredModelInfo[];
  unavailable?: UnavailableModelInfo[];
} {
  if (!includeDeclared) return { object: "list", data: full.data };
  return {
    object: "list",
    data: full.data,
    declared: full.declared,
    unavailable: full.unavailable,
  };
}

function createdAtForRoute(route: workloadRuntime.ClusterRoute, resolved: ResolvedEnv): number {
  if (isPeerClusterRoute(route)) return 0;
  if (route.kind === "ModelHost") {
    const state = readModelHostState({ name: route.workload }, resolved);
    if (state?.startedAt) return Math.floor(new Date(state.startedAt).getTime() / 1000);
  } else {
    const state = readServerState({ name: route.workload }, resolved);
    if (state?.startedAt) return Math.floor(new Date(state.startedAt).getTime() / 1000);
  }
  return 0;
}

type RouteDiscoveryReason =
  | "local_runtime_unreadable"
  | "peer_config_unreadable"
  | "peer_snapshots_unavailable";

export class RouteDiscoveryUnavailable extends Error {
  constructor(readonly reason: RouteDiscoveryReason) {
    super("Route discovery unavailable");
  }
}

function proxyPeerSnapshots(): ReadonlyMap<string, workloadRuntime.PeerSnapshot> {
  return clusterRoutingOverrideForTests?.peerSnapshots ?? productionPeerSnapshots;
}

let knownPeerConfigPath: string | undefined;

function configuredProxyPeers(): PeerNode[] {
  if (clusterRoutingOverrideForTests?.clusterPeers !== undefined) {
    return clusterRoutingOverrideForTests.clusterPeers;
  }
  const path = defaultConfigPath();
  try {
    const peers = listPeers({ requireConfig: true });
    if (peers.length > 0) knownPeerConfigPath = path;
    else if (knownPeerConfigPath === path) knownPeerConfigPath = undefined;
    return peers;
  } catch (error) {
    // A standalone agent does not require kubeconfig. Published snapshots
    // alone do not establish that this process read from this config path.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && knownPeerConfigPath !== path) {
      return [];
    }
    throw new RouteDiscoveryUnavailable("peer_config_unreadable");
  }
}

function listRoutesForProxy(resolved: ResolvedEnv): workloadRuntime.ClusterRoute[] {
  let localRoutes: workloadRuntime.LocalRoute[];
  try {
    localRoutes = workloadRuntime.listLocalRoutes(resolved);
  } catch {
    throw new RouteDiscoveryUnavailable("local_runtime_unreadable");
  }
  return workloadRuntime.listClusterRoutes(
    localRoutes,
    proxyPeerSnapshots(),
    { peers: configuredProxyPeers() },
    Date.now(),
    { stageByModel: workloadRuntime.catalogQualificationStages(resolved) },
  );
}

/** Called only when the serving catalog is empty. */
export function checkEmptyServingCatalog(): void {
  const peers = configuredProxyPeers();
  if (peers.length === 0) return;
  const snapshots = proxyPeerSnapshots();
  const now = Date.now();
  if (
    peers.every((peer) => {
      const snapshot = snapshots.get(peer.id);
      return (
        snapshot?.pressure !== "NORMAL" ||
        now - snapshot.fetchedAt > workloadRuntime.PEER_ROUTE_STALE_MS
      );
    })
  ) {
    throw new RouteDiscoveryUnavailable("peer_snapshots_unavailable");
  }
}

/**
 * Proxy route order (#518): healthy, then degraded, then experimental — a
 * degraded route sorts behind a healthy one and ahead of an experimental one —
 * then ModelRun before ModelHost, then workload name, kept in parity with
 * compareDeployments in routing/catalog.ts. An experimental route whose
 * model is a default-target id is dropped entirely, so requests for that
 * id fall through to the node's default endpoint instead of being captured
 * by the experimental workload.
 */
function orderedProxyRoutes(resolved: ResolvedEnv): workloadRuntime.ClusterRoute[] {
  const defaultTargets = defaultTargetModelIds(resolved);
  const routes = listRoutesForProxy(resolved).filter(
    (route) => !(isExperimentalRoute(route) && defaultTargets.has(route.model)),
  );
  routes.sort((a, b) => {
    const tierDelta = legacyQualificationTier(a) - legacyQualificationTier(b);
    if (tierDelta !== 0) return tierDelta;
    if (a.kind !== b.kind) return a.kind === "ModelRun" ? -1 : 1;
    return a.workload.localeCompare(b.workload);
  });
  return routes;
}

type DeclaredUnavailableEntry = {
  catalogId: string;
  reason: string;
};

/**
 * Catalog rows declared unavailable (#280 D-2). Iterates the catalog in
 * load order — builtin rows first, then custom — so the last row for a
 * rel wins, mirroring catalogQualificationStages: a later row that
 * declares the rel available (or drops the declaration) clears any
 * earlier unavailable entry.
 */
function declaredUnavailableModels(resolved: ResolvedEnv): {
  byRel: Map<string, DeclaredUnavailableEntry>;
  relByCatalogId: Map<string, string>;
} {
  const byRel = new Map<string, DeclaredUnavailableEntry>();
  for (const row of listCatalog("all", {
    customCatalogFile: workloadRuntime.customCatalogFileFor(resolved),
  })) {
    const availability = row.availability;
    if (availability === undefined || availability.declared === "available") {
      byRel.delete(row.rel);
      continue;
    }
    byRel.set(row.rel, {
      catalogId: row.id,
      reason: availability.reason,
    });
  }
  // Every row's id maps to its rel, whatever that row declares: a builtin
  // id must still resolve when a custom row redeclares its rel as
  // unavailable under another id (#280). Availability is then read from
  // byRel, the winning declaration per rel.
  const relByCatalogId = new Map<string, string>();
  for (const row of listCatalog("all", {
    customCatalogFile: workloadRuntime.customCatalogFileFor(resolved),
  })) {
    relByCatalogId.set(row.id, row.rel);
  }
  return { byRel, relByCatalogId };
}

// Negated predicates do not narrow, so pin the local side of the union
// explicitly (#220).
const isLocalClusterRoute = (
  route: workloadRuntime.ClusterRoute,
): route is workloadRuntime.LocalRoute => !isPeerClusterRoute(route);

function buildListOpenAIModels(resolved: ResolvedEnv): OpenAIModelListResponse {
  const data: (ModelInfo & { experimental?: true; degraded?: true })[] = [];
  const winners = new Map<string, { kind: string; workload: string }>();
  const localWinners = new Map<string, workloadRuntime.LocalRoute>();
  for (const route of orderedProxyRoutes(resolved)) {
    const prior = winners.get(route.model);
    if (prior) {
      console.warn(
        `[openaiProxy] route-map collision on model='${route.model}': keeping ${prior.kind}:${prior.workload}, ignoring ${route.kind}:${route.workload}`,
      );
      continue;
    }
    winners.set(route.model, { kind: route.kind, workload: route.workload });
    if (isLocalClusterRoute(route)) localWinners.set(route.model, route);
    const entry: ModelInfo & { experimental?: true; degraded?: true } = {
      id: route.model,
      object: "model",
      created: createdAtForRoute(route, resolved),
      owned_by: route.kind === "ModelHost" ? "llamactl-host" : "llamactl-agent",
      capabilities: ["chat"],
      ...(isExperimentalRoute(route) ? { experimental: true as const } : {}),
      ...(isDegradedRoute(route) ? { degraded: true as const } : {}),
    };
    data.push(entry);
  }
  const response: OpenAIModelListResponse = {
    object: "list",
    data,
    unavailable: unavailableModelEntries(resolved, winners),
    declared: [],
  };
  servingModelWinners.set(response, localWinners);
  return response;
}

/**
 * The `/v1/models` listing gated on declared ModelHost readiness (#220).
 *
 * This gates only the `/v1/models` publication: chat routing is now gated
 * separately by servingRouteForModel, which caches its readiness verdicts for
 * SERVING_ROUTE_READINESS_TTL_MS (#280 DF-07). The sync listOpenAIModels is
 * unchanged. This listing still probes every declared host per call with no
 * verdict cache, so a wedged host adds up to SERVING_MODELS_PROBE_TIMEOUT_MS
 * of latency per request; probes run concurrently, so the bound does not grow
 * with host count.
 */
export async function listServingOpenAIModels(
  resolved: ResolvedEnv = resolveEnv(),
  opts: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): Promise<OpenAIModelListResponse> {
  const base = getCachedModelsResponse(resolved);
  const full: OpenAIModelListResponse = {
    ...base,
    declared: declaredModelInfos(resolved, base),
  };
  const winners = servingModelWinners.get(base);
  const gated: workloadRuntime.LocalRoute[] = [];
  if (winners) {
    for (const winner of winners.values()) {
      if (winner.readiness !== undefined) gated.push(winner);
    }
  }
  if (gated.length === 0) return full;
  const { warming } = await workloadRuntime.partitionServingRoutes(gated, {
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
    timeoutMs: opts.timeoutMs ?? SERVING_MODELS_PROBE_TIMEOUT_MS,
  });
  const warmingIds = new Set(warming.map((route) => route.model));
  return { ...full, data: full.data.filter((model) => !warmingIds.has(model.id)) };
}

/**
 * #280 D-2: the `unavailable` sibling array of listOpenAIModels. Declared-
 * unavailable rels lose to a live route (a rel in `winners`) and to a
 * default-target id; surviving rels sort with the default JS string order.
 */
function unavailableModelEntries(
  resolved: ResolvedEnv,
  winners: ReadonlyMap<string, unknown>,
): UnavailableModelInfo[] {
  const { byRel } = declaredUnavailableModels(resolved);
  const stages = workloadRuntime.catalogQualificationStages(resolved);
  const defaultTargets = defaultTargetModelIds(resolved);
  const unavailable: UnavailableModelInfo[] = [];
  for (const rel of [...byRel.keys()].sort()) {
    if (winners.has(rel) || defaultTargets.has(rel)) continue;
    const entry = byRel.get(rel);
    if (!entry) continue;
    const stage = stages.get(rel);
    unavailable.push({
      id: rel,
      object: "model",
      created: 0,
      owned_by: "llamactl-catalog",
      catalogId: entry.catalogId,
      status: "unavailable",
      reason: entry.reason,
      ...(stage === undefined ? {} : { qualification: { stage } }),
      routable: false,
    });
  }
  return unavailable;
}

/**
 * #280 DF-07: the `declared` sibling array of listOpenAIModels. Runs
 * outside the models-response cache so source mutations are observed on
 * the next call. Non-ready entries only; ids already live in `data`,
 * declared `unavailable`, or default-target are skipped — a declared
 * entry never shadows a real route or a stronger declaration.
 */
function declaredModelInfos(
  resolved: ResolvedEnv,
  base: OpenAIModelListResponse,
): DeclaredModelInfo[] {
  const routedIds = new Set(base.data.map((model) => model.id));
  const unavailableIds = new Set(base.unavailable.map((entry) => entry.id));
  const defaultTargets = defaultTargetModelIds(resolved);
  let stages: Map<string, QualificationStage> | undefined;
  const stageOf = (id: string): QualificationStage | undefined =>
    (stages ??= workloadRuntime.catalogQualificationStages(resolved)).get(id);
  const declared: DeclaredModelInfo[] = [];
  for (const entry of declaredModelEntries()) {
    if (entry.state === "ready") continue;
    if (routedIds.has(entry.id) || unavailableIds.has(entry.id) || defaultTargets.has(entry.id)) {
      continue;
    }
    declared.push({
      id: entry.id,
      object: "model",
      created: 0,
      owned_by: "llamactl-declared",
      workload: entry.workload,
      kind: entry.kind,
      status: entry.state,
      auto_load_eligible: entry.autoLoadEligible,
      routable: false,
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(stageOf(entry.id) === "experimental" ? { experimental: true as const } : {}),
      ...(stageOf(entry.id) === "degraded" ? { degraded: true as const } : {}),
    });
  }
  return declared;
}

const WORKLOAD_STATE_FILES = [
  "llama-server.pid",
  "server.state",
  "modelhost.pid",
  "modelhost.state",
];

function statMtimeNs(path: string): string {
  try {
    return statSync(path, { bigint: true }).mtimeNs.toString();
  } catch {
    return "-";
  }
}

// Cache key for the route/models caches. The parent workloads/ dir mtime alone
// is stale-prone: a model restart rewrites workloads/<name>/{modelhost,server}.state
// in place, which bumps the FILE mtime but not the parent dir's — so the caches
// kept serving the old route until a manual `touch` of the workloads dir. Fold
// each workload subdir AND its pid/state files into the signature so any restart
// invalidates the cache automatically.
function workloadRuntimeCacheSignature(resolved: ResolvedEnv): string {
  const root = workloadRuntime.workloadRuntimeRoot(resolved);
  const parts: string[] = [statMtimeNs(root)];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      parts.push(entry.name, statMtimeNs(dir));
      for (const file of WORKLOAD_STATE_FILES) parts.push(statMtimeNs(join(dir, file)));
    }
  } catch (error) {
    // A cached route cannot vouch for an inventory we can no longer read.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new RouteDiscoveryUnavailable("local_runtime_unreadable");
    }
  }
  // #518: catalog qualification join — editing the custom catalog must
  // invalidate the route/models caches without a workload restart.
  parts.push(statMtimeNs(workloadRuntime.customCatalogFileFor(resolved)));
  // #518: qualification pin overrides — editing the overrides file must
  // invalidate the route/models caches without a workload restart. Same
  // resolver catalogQualificationStages reads, so the stat tracks that file.
  parts.push(statMtimeNs(qualificationOverridesFileFor(resolved)));
  const peerConfig = defaultConfigPath();
  parts.push(peerConfig, statMtimeNs(peerConfig));
  return parts.join("|");
}

function nextPeerExpiry(now: number): number {
  let expiresAt = Number.POSITIVE_INFINITY;
  for (const snapshot of proxyPeerSnapshots().values()) {
    const expiry = snapshot.fetchedAt + workloadRuntime.PEER_ROUTE_STALE_MS + 1;
    if (expiry > now) expiresAt = Math.min(expiresAt, expiry);
  }
  return expiresAt;
}

let modelsResponseCache: {
  sig: string;
  expiresAt: number;
  response: OpenAIModelListResponse;
} | null = null;

function getCachedModelsResponse(resolved: ResolvedEnv): OpenAIModelListResponse {
  const sig = workloadRuntimeCacheSignature(resolved);
  const now = Date.now();
  if (modelsResponseCache?.sig === sig && now < modelsResponseCache.expiresAt) {
    return modelsResponseCache.response;
  }
  const response = buildListOpenAIModels(resolved);
  modelsResponseCache = { sig, response, expiresAt: nextPeerExpiry(now) };
  return response;
}

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  return lower.includes("application/json") || lower.includes("+json");
}

function isPeerClusterRoute(
  route: workloadRuntime.ClusterRoute,
): route is Extract<workloadRuntime.ClusterRoute, { isPeer: true }> {
  return "isPeer" in route;
}

function peerTlsForRoute(
  route: RoutedEntry | undefined,
): { ca: string; serverName?: string } | undefined {
  if (!route?.isPeer || !route.certificate) return undefined;
  return { ca: route.certificate, ...omitUndefined({ serverName: route.tlsServerName }) };
}

function requestedModelFromBody(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as { model?: unknown };
    return typeof parsed.model === "string" ? parsed.model : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Return the set of model IDs that the default llama-server at
 * LLAMA_CPP_HOST:LLAMA_CPP_PORT serves: the non-empty values of
 * LLAMA_CPP_SERVER_ALIAS (passed as `--alias` by server.ts launchBackground)
 * and LLAMA_CPP_DEFAULT_MODEL. See #306.
 */
export function defaultTargetModelIds(resolved: ResolvedEnv): Set<string> {
  const ids = new Set<string>();
  if (resolved.LLAMA_CPP_SERVER_ALIAS) ids.add(resolved.LLAMA_CPP_SERVER_ALIAS);
  if (resolved.LLAMA_CPP_DEFAULT_MODEL) ids.add(resolved.LLAMA_CPP_DEFAULT_MODEL);
  return ids;
}

/**
 * Build a 404 response for a model that is present in the JSON body but
 * matches no route entry in the (non-empty) route map.  See #306.
 */
function modelNotRoutedResponse(model: string, knownModels: string[]): Response {
  return Response.json(
    {
      error: {
        message: `model '${model}' is not routed by this proxy; known models: ${knownModels.join(", ") || "(none)"}`,
        type: "invalid_request_error",
        code: "model_not_routed",
        param: "model",
        known_models: knownModels,
      },
    },
    { status: 404 },
  );
}

/**
 * Build a 503 response for an exact pin of a catalog row declared
 * unavailable (#280 D-2). No Retry-After: the condition clears only when
 * the catalog or the artifact changes, not on a timer.
 */
function modelUnavailableResponse(
  model: string,
  rejection: Extract<CapabilityRejection, { reason: "model-unavailable" }>,
): Response {
  return Response.json(
    {
      error: {
        message: `model '${model}' is declared unavailable: ${rejection.availabilityReason}`,
        type: "model_unavailable",
        code: "model_unavailable",
        param: "model",
        reason: rejection.availabilityReason,
      },
    },
    { status: 503 },
  );
}

function targetForEntry(entry: RouteEntry, pathname: string, search: string): string {
  return entry.isPeer && entry.peerEndpoint
    ? `${entry.peerEndpoint}${pathname}${search}`
    : `http://${entry.host}:${String(entry.port)}${pathname}${search}`;
}

type RouteEntry = {
  host: string;
  port: number;
  workload: string;
  kind: "ModelRun" | "ModelHost";
  pid?: number;
  engine: workloadRuntime.LocalRoute["engine"];
  requiresOwnerTransport?: true;
  model: string;
  /** Catalog-qualified experimental (#518); kept for downstream consumers
   *  of the route entry, never routed by implicitly. */
  experimental?: true;
  isPeer?: true;
  peerEndpoint?: string;
  certificate?: string;
  tlsServerName?: string;
  token?: string;
  targetNodeId?: string;
  /** Peer workload's boot token: its runtime-record epoch when llamactl
   *  manages it, else its /v1/models `created` once two consecutive reads
   *  agree, null otherwise; folded into the response-cache epoch so a peer
   *  restart/swap invalidates cross-node entries. */
  revision?: string | null;
};

type RoutedEntry = RouteEntry & { target: string };

interface KvRuntime {
  storage: KvStorage;
  registry: KvRegistry;
  allocators: Map<string, SlotAllocator>;
  slotClients: Map<string, { endpoint: string; client: UpstreamSlotClient }>;
}

interface ResponseCacheRuntime {
  storage: ResponseCacheStorage;
  registry: ResponseCacheRegistry;
}

interface KvRequestState {
  runtime: KvRuntime;
  workload: string;
  slotDir: string;
  model?: string | null;
  host: string;
  port: number;
  quantBits: number;
  ctxSize: number;
  workloadEpoch: string;
  sha: string;
  prefixMetric: number;
  shouldPersist: boolean;
  warmHitSha: string | null;
  warmHitUpstreamSlotFile: string | null;
  warmHitLease: { slotId: number; release: () => void } | null;
  warmHitExpectedFirstResponseToken: string | null;
  enforceFirstTokenEquivalence: boolean;
}

interface ResponseCacheRequestState {
  runtime: ResponseCacheRuntime;
  sha: string;
  model: string;
  workload: string;
  workloadEpoch: string;
  protocolVariant: "openai" | "anthropic" | "responses";
  deterministic: boolean;
  requestBodyBytes: number;
}

/**
 * Per-request options for {@link proxyOpenAI}. #518 (c): `preferredWorkload`
 * carries the unified ranker's local-http replica pick so an alias pin can be
 * served by that workload ahead of alias order, without lifting experimental
 * or withdrawn candidates or skipping the preferred candidate's readiness
 * verdict.
 */
export interface ProxyOpenAIOptions {
  preferredWorkload?: string;
  trustedColdOwner?: ColdEngineForwarder;
}

type ProxyContext = {
  req: Request;
  resolved: ResolvedEnv;
  target: string;
  pathname: string;
  search: string;
  init: RequestInit;
  bodyText?: string;
  preferredWorkload?: string;
  trustedColdOwner?: ColdEngineForwarder;
  acceptedLocalDemand?: LocalEngineForwarder;
  coldRoute?: Pick<ColdEngineDispatch, "declaration" | "path">;
  isAnthropic?: boolean;
  anthropicModel?: string;
  anthropicRequest?: AnthropicMessagesRequest;
  isResponsesApi?: boolean;
  responsesRequest?: ResponsesApiRequest;
  route?: RoutedEntry;
  kv?: KvRequestState;
  responseCache?: ResponseCacheRequestState;
  responseCacheHit?: Response;
  responseCacheCanonicalBody?: Uint8Array;
  /**
   * Captured by maybeInjectOmlxSaveHandle BEFORE the save-handle injection
   * forces stream:false on the upstream request. If the client originally
   * asked for SSE, the response path synthesizes an OpenAI-compatible
   * text/event-stream body from the upstream JSON completion so the client's
   * SDK does not crash parsing JSON when it expected events.
   */
  clientRequestedStream?: boolean;
  /**
   * #520: predicate over local workload names reporting whether the request's
   * session is already bound to that workload. Set only when the session id is
   * valid and both the session and lease registries are installed; consulted by
   * servingRouteForModel to prefer the bound workload among route candidates.
   */
  sessionAffinity?: (workload: string) => boolean;
};

let routeMapCache: { sig: string; expiresAt: number; map: RouteMap } | null = null;
let routeMapBuildCount = 0;
// #280 DF-07: serving-readiness verdict cache for chat routing. Keyed
// `${workload}\0${host}\0${port}\0${pid}\0${path}` so a restart (new pid)
// re-probes; the stored promise gives in-flight dedupe. Expired verdicts are
// swept on each miss, so entries keyed by restart (new pid or port) do not
// accumulate (#367). TTL SERVING_ROUTE_READINESS_TTL_MS unless the test seam
// overrides it.
const servingVerdictCache = new Map<string, { expiresAt: number; verdict: Promise<boolean> }>();
// #280 DF-07: ids whose last routing outcome was warming, mapped to the
// clock instant their record expires. Read fresh by serve-registered sources
// via servingWarmingModelIds to project a 'loading' declared state. Expired
// records are swept on each new warming record, so ids that left the route map
// (alias rename, removed workload, peer churn) do not accumulate (#367).
const servingWarmingRecords = new Map<string, number>();
// #280 DF-07: per-workload refcount of active route withdrawals. A workload
// under eviction has its local routes pulled from the serving gate for the
// stop's duration, so a pin during the window is refused draining instead of
// forwarded to a dying engine. The marker is set synchronously by
// withdrawServingRoute, before the caller starts stop().
const servingWithdrawnRoutes = new Map<string, number>();
// #280 DF-07: test seam for the chat-routing readiness gate. Null uses Date.now,
// SERVING_ROUTE_READINESS_TTL_MS and SERVING_MODELS_PROBE_TIMEOUT_MS, and reads
// globalThis.fetch at call time (never captured at module load).
let servingReadinessSeam: {
  timeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
  fetch?: typeof fetch;
} | null = null;

const servingReadinessNow = (): number => servingReadinessSeam?.now?.() ?? Date.now();
const servingReadinessTtlMs = (): number =>
  servingReadinessSeam?.ttlMs ?? SERVING_ROUTE_READINESS_TTL_MS;
const servingReadinessTimeoutMs = (): number =>
  servingReadinessSeam?.timeoutMs ?? SERVING_MODELS_PROBE_TIMEOUT_MS;

/**
 * Install the chat-routing serving-readiness test seam (#280 DF-07). Null
 * restores production defaults (Date.now, SERVING_ROUTE_READINESS_TTL_MS,
 * SERVING_MODELS_PROBE_TIMEOUT_MS, and a call-time read of globalThis.fetch).
 */
export function __setOpenAIProxyServingReadinessForTests(
  opts: {
    timeoutMs?: number;
    ttlMs?: number;
    now?: () => number;
    fetch?: typeof fetch;
  } | null,
): void {
  servingReadinessSeam = opts;
}

/**
 * Non-expired warming model ids (#280 DF-07), evaluated with the seam clock.
 * A serve-registered declared-model source reads this fresh so a warming pin
 * projects 'loading' rather than 'ready'.
 */
export function servingWarmingModelIds(): ReadonlySet<string> {
  const now = servingReadinessNow();
  const live = new Set<string>();
  for (const [model, expiresAt] of servingWarmingRecords) {
    if (expiresAt > now) live.add(model);
  }
  return live;
}

function recordServingWarming(model: string): void {
  const now = servingReadinessNow();
  for (const [recordedModel, expiresAt] of servingWarmingRecords) {
    if (expiresAt <= now) servingWarmingRecords.delete(recordedModel);
  }
  servingWarmingRecords.set(model, now + servingReadinessTtlMs());
}

function clearServingWarming(model: string): void {
  servingWarmingRecords.delete(model);
}

// #280 DF-07: a workload is withdrawn only while its refcount is strictly
// positive; never test map presence, so a stray non-positive entry can never
// withdraw a route.
function isRouteWithdrawn(workload: string): boolean {
  return (servingWithdrawnRoutes.get(workload) ?? 0) > 0;
}

/**
 * Withdraw a workload's local serving routes (#280 DF-07), returning an
 * idempotent release. Refcounted so overlapping withdrawals (e.g. a fenced
 * stop racing an eviction) each hold the route until they release. Synchronous:
 * the marker is set before the caller begins the stop. Part of #280 DF-07.
 */
export function withdrawServingRoute(workload: string): () => void {
  servingWithdrawnRoutes.set(workload, (servingWithdrawnRoutes.get(workload) ?? 0) + 1);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const next = (servingWithdrawnRoutes.get(workload) ?? 0) - 1;
    if (next <= 0) {
      servingWithdrawnRoutes.delete(workload);
    } else {
      servingWithdrawnRoutes.set(workload, next);
    }
  };
}

/**
 * Workloads whose route refcount is currently positive (#280 DF-07), as a
 * fresh Set. A serve-registered declared-model source reads this fresh so a
 * withdrawing workload projects 'draining' rather than 'ready'.
 */
export function servingWithdrawnWorkloads(): ReadonlySet<string> {
  const live = new Set<string>();
  for (const [workload, count] of servingWithdrawnRoutes) {
    if (count > 0) live.add(workload);
  }
  return live;
}

function servingReadinessVerdict(
  entry: RouteEntry,
  readiness: ModelHostReadiness,
  probeKey: string,
): Promise<boolean> {
  const selected =
    entry.isPeer === true ? undefined : selectLocalEngineReadiness(entry, readiness.path);
  if (selected === null) return Promise.resolve(false);
  const fetchImpl = selected ?? servingReadinessSeam?.fetch;
  const now = servingReadinessNow();
  const cached = servingVerdictCache.get(probeKey);
  if (cached !== undefined && cached.expiresAt > now) return cached.verdict;
  const verdict = checkServingReadiness({ host: entry.host, port: entry.port }, readiness, {
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
    timeoutMs: servingReadinessTimeoutMs(),
  }).catch(() => false);
  for (const [key, cachedEntry] of servingVerdictCache) {
    if (cachedEntry.expiresAt <= now) servingVerdictCache.delete(key);
  }
  servingVerdictCache.set(probeKey, { expiresAt: now + servingReadinessTtlMs(), verdict });
  return verdict;
}

type ServingRouteOutcome =
  | { routed: RoutedEntry }
  | { warming: RouteEntry }
  | { withdrawn: RouteEntry; withdrawnEntries: readonly RouteEntry[] }
  | null;

/**
 * #520: pick the live candidate a session's id is already bound to, scanned in
 * route order. Peer candidates are never consulted (short-circuit on
 * `isPeer !== true`) so a peer whose workload id equals a bound name is never
 * preferred. A bound candidate with no readiness is routed untouched; one with
 * readiness is routed only when its cached verdict passes, otherwise null so
 * selection continues unchanged (acquisition then refuses with 409).
 */
async function boundSessionRoute(
  live: readonly RouteCandidate[],
  pathname: string,
  search: string,
  sessionAffinity: ((workload: string) => boolean) | undefined,
): Promise<RoutedEntry | null> {
  if (sessionAffinity === undefined) return null;
  const affinity = sessionAffinity;
  const bound = live.find(
    (candidate) => candidate.entry.isPeer !== true && affinity(candidate.entry.workload),
  );
  if (bound === undefined) return null;
  if (bound.readiness !== undefined && bound.probeKey !== undefined) {
    const ready = await servingReadinessVerdict(bound.entry, bound.readiness, bound.probeKey);
    if (!ready) return null;
  }
  return { ...bound.entry, target: targetForEntry(bound.entry, pathname, search) };
}

/**
 * Lift a preferred local replica to the head of the live candidate set
 * (#518 (c)), leaving alias order untouched on a miss. Peers never match — a
 * peer's workload key can collide with a local one — and an experimental match
 * does not lead while any live candidate is non-experimental (#518 (a)).
 */
function applyPreferredWorkload(
  live: readonly RouteCandidate[],
  preferredWorkload: string | undefined,
): RouteCandidate[] {
  if (preferredWorkload === undefined || preferredWorkload.length === 0) {
    return [...live];
  }
  const matchIndex = live.findIndex(
    (candidate) =>
      candidate.entry.isPeer !== true && candidate.entry.workload === preferredWorkload,
  );
  const match = matchIndex < 0 ? undefined : live[matchIndex];
  if (match === undefined) return [...live];
  if (
    match.entry.experimental === true &&
    live.some((candidate) => candidate.entry.experimental !== true)
  ) {
    return [...live];
  }
  const rest = live.filter((_candidate, index) => index !== matchIndex);
  return [match, ...rest];
}

/**
 * Chat routing gate (#280 DF-07): pick a route candidate that passes declared
 * serving readiness. null means no route (the existing route-miss path). A
 * workload under eviction has its local (non-peer) routes withdrawn for the
 * stop's duration; those candidates are dropped before selection, and when
 * every candidate for the id is withdrawn the winner is reported withdrawn
 * (the caller synthesizes a draining rejection). The first surviving candidate
 * carrying no readiness wins untouched — no probe, no cache. Otherwise the
 * fallback set mirrors #518's selectCatalogCandidates: a non-experimental
 * candidate drops the experimental ones. Every candidate in that set gets its
 * cached-or-fresh verdict concurrently (each bounded by the probe timeout,
 * failing closed); the first in order with no readiness or a true verdict is
 * routed. When none qualifies, the winner is reported warming.
 *
 * #520 session affinity: `sessionAffinity` is consulted only when both the
 * session and lease seams are installed and the session id is valid (the
 * caller sets it once per request from the registries it captured before route
 * resolution). When present, the first live candidate that is local
 * (`isPeer !== true`, so peer candidates are never queried and a peer whose
 * workload id equals a bound name is never preferred — peer routes hold no
 * session refcount) and reports a binding wins, scanned in route order and
 * ahead of the winner shortcut and the #518 experimental fallback. A withdrawn
 * bound workload is not a candidate. A bound candidate must still pass its
 * readiness verdict; if that verdict is false selection proceeds unchanged and
 * session acquisition refuses with 409 (not a warming 503). A bound session
 * stays on its experimental workload: affinity wins over #518 experimental
 * ordering and fallback exclusion, but cannot resurrect routes that
 * orderedProxyRoutes dropped. The binding is also evaluated ahead of the #518
 * (c) `preferredWorkload` hint: the hint only reorders the live set that the
 * binding scan walks, so a session bound to one replica stays there even when
 * the ranker prefers another. Latency note: a bound candidate carrying
 * readiness has its verdict awaited on its own before the fallback probe set
 * is started, so a cold verdict for the bound workload adds one probe round
 * trip ahead of the fallback; the verdict is cached afterwards (TTL), so later
 * requests pay nothing extra.
 *
 * #518 (c): after the withdrawn filter and before the winner is read, a
 * preferred local workload (the unified ranker's pick) is lifted to the head
 * of the live set, so an alias pin is served by that replica. Peers never match
 * (a peer's workload key can collide with a local one); the hint is ignored —
 * leaving alias order — when it names no live candidate, when the match is
 * experimental while any live candidate is non-experimental (#518 (a):
 * experimental never wins an alias), or when no hint was supplied. The
 * readiness/fallback logic then runs on the reordered set unchanged, so a
 * warming preferred host still falls back in alias order and is never
 * forwarded to without its verdict.
 */
async function servingRouteForModel(
  candidates: readonly RouteCandidate[],
  pathname: string,
  search: string,
  preferredWorkload?: string,
  sessionAffinity?: (workload: string) => boolean,
): Promise<ServingRouteOutcome> {
  if (candidates.length === 0) return null;
  // Only local routes are ever withdrawn: a peer route lives on another node's
  // engine and is never the subject of this node's stop fence.
  const filtered = candidates.filter(
    (candidate) => candidate.entry.isPeer === true || !isRouteWithdrawn(candidate.entry.workload),
  );
  if (filtered.length === 0) {
    const first = candidates[0];
    if (first === undefined) return null;
    return {
      withdrawn: first.entry,
      withdrawnEntries: candidates.map((candidate) => candidate.entry),
    };
  }
  const live = applyPreferredWorkload(filtered, preferredWorkload);
  // #520: session binding is evaluated ahead of the ranked hint's winner and
  // the #518 fallback; scanning the hint-reordered live set is fine because
  // the binding, not position, decides.
  const boundRoute = await boundSessionRoute(live, pathname, search, sessionAffinity);
  if (boundRoute !== null) return { routed: boundRoute };
  const winner = live[0];
  if (winner === undefined) return null;
  if (winner.readiness === undefined) {
    return { routed: { ...winner.entry, target: targetForEntry(winner.entry, pathname, search) } };
  }
  const hasNonExperimental = live.some((candidate) => candidate.entry.experimental !== true);
  const fallback = hasNonExperimental
    ? live.filter((candidate) => candidate.entry.experimental !== true)
    : live;
  const verdicts = await Promise.all(
    fallback.map((candidate) =>
      candidate.readiness === undefined || candidate.probeKey === undefined
        ? Promise.resolve(true)
        : servingReadinessVerdict(candidate.entry, candidate.readiness, candidate.probeKey),
    ),
  );
  for (const [index, candidate] of fallback.entries()) {
    if (candidate.readiness === undefined || (verdicts[index] ?? false)) {
      return {
        routed: { ...candidate.entry, target: targetForEntry(candidate.entry, pathname, search) },
      };
    }
  }
  return { warming: winner.entry };
}
let clusterRoutingOverrideForTests: {
  clusterPeers?: PeerNode[];
  peerSnapshots?: Map<string, workloadRuntime.PeerSnapshot>;
} | null = null;
// Production peer-snapshot store, refreshed by the peer-snapshot poller running
// in the proxy process (startAgentServer). Empty until the poller publishes —
// so a node with no peers (or before the first poll) routes only local models.
let productionPeerSnapshots = new Map<string, workloadRuntime.PeerSnapshot>();
// #280 DF-07: declared-model entry source, read fresh on every route
// miss and every /v1/models listing — never cached — so manifest
// changes and in-place source mutations are observed without
// re-registration.
let declaredModelSource: (() => readonly unknown[]) | null = null;
// #280 DF-07: optional change signature published with the declared source
// (serve.ts passes a manifest stat signature). Folded into the stale-binding
// projection key below; never consulted by the route-miss or listing paths.
let declaredModelSourceSignature: (() => string) | null = null;
// #280 DF-07: declared bindings for the routed hot path, keyed on the
// route-map runtime signature, source signature and withdrawn set. A routed
// request consults this instead of evaluating the declared source, so the
// happy path spawns no `ps` and parses no manifest while nothing changes.
let declaredBindingCache: {
  key: string;
  byId: ReadonlyMap<string, DeclaredModelEntryV1>;
} | null = null;
// #281 DF-08: opt-in cold-pin queue probe config and a monotonic id so every
// probe carries a unique requestId/principal. Null (the default) keeps the
// declared 503 byte-identical.
let coldPinQueueProbe: ColdPinQueueProbeConfig | null = null;
let coldPinProbeSeq = 0;

/**
 * Publish the opt-in cold-pin queue probe config consulted by the declared
 * 503 path. No production caller in this PR; null (the default) leaves the
 * declared rejection byte-identical. Part of #281.
 */
export function setColdPinQueueProbe(config: ColdPinQueueProbeConfig | null): void {
  coldPinQueueProbe = config;
}

/**
 * Publish the declared-model entry source (workload manifests projected
 * to DeclaredModelEntryV1). Nulling the route/models caches mirrors
 * setPeerSnapshots: entries read through a stale route map would be
 * masked by cached state.
 */
export function setDeclaredModelSource(
  source: (() => readonly unknown[]) | null,
  options: { signature?: () => string } = {},
): void {
  declaredModelSource = source;
  declaredModelSourceSignature = source === null ? null : (options.signature ?? null);
  declaredBindingCache = null;
  routeMapCache = null;
  modelsResponseCache = null;
}

/**
 * Publish the latest peer fleet snapshots so cross-node (peer) models become
 * routable through this proxy. listClusterRoutes already filters stale entries
 * (>30s by fetchedAt) and HIGH-pressure peers; the poller just keeps the map
 * fresh. Invalidates the route-map cache since its signature does not track
 * peer-snapshot changes.
 */
export function setPeerSnapshots(snapshots: Map<string, workloadRuntime.PeerSnapshot>): void {
  productionPeerSnapshots = snapshots;
  routeMapCache = null;
  modelsResponseCache = null;
}
function invalidateRouteCacheEntry(model: string): void {
  if (routeMapCache) {
    routeMapCache.map.winner.delete(model);
  }
  routeMapCache = null;
  modelsResponseCache = null;
}

type RouteCandidate = {
  entry: RouteEntry;
  readiness?: ModelHostReadiness;
  probeKey?: string;
};

type RouteMap = {
  winner: Map<string, RouteEntry>;
  candidates: Map<string, RouteCandidate[]>;
};

function routeEntryFor(route: workloadRuntime.ClusterRoute): RouteEntry {
  const peerFields = isPeerClusterRoute(route)
    ? {
        isPeer: true as const,
        peerEndpoint: route.peerEndpoint,
        ...omitUndefined({ certificate: route.certificate }),
        ...omitUndefined({ tlsServerName: route.tlsServerName }),
        ...omitUndefined({ token: route.token }),
        targetNodeId: route.targetNodeId,
        ...omitUndefined({ revision: route.revision }),
      }
    : {};
  return {
    host: route.host,
    port: route.port,
    workload: route.workload,
    kind: route.kind,
    engine: route.engine,
    model: route.model,
    ...(isExperimentalRoute(route) ? { experimental: true as const } : {}),
    ...("pid" in route ? { pid: route.pid } : {}),
    ...(route.requiresOwnerTransport === true ? { requiresOwnerTransport: true } : {}),
    ...peerFields,
  };
}

function readinessProbeFieldsFor(
  route: workloadRuntime.ClusterRoute,
): { readiness: ModelHostReadiness; probeKey: string } | Record<never, never> {
  if (isPeerClusterRoute(route) || route.readiness === undefined) return {};
  return {
    readiness: route.readiness,
    probeKey: `${route.workload}\0${route.host}\0${String(route.port)}\0${String(route.pid)}\0${route.readiness.path}`,
  };
}

function buildRouteMap(resolved: ResolvedEnv): RouteMap {
  routeMapBuildCount += 1;
  const winner = new Map<string, RouteEntry>();
  const candidates = new Map<string, RouteCandidate[]>();
  const winners = new Map<string, { kind: string; workload: string }>();
  for (const route of orderedProxyRoutes(resolved)) {
    const entry = routeEntryFor(route);
    const candidate: RouteCandidate = { entry, ...readinessProbeFieldsFor(route) };
    const prior = candidates.get(route.model);
    if (prior === undefined) {
      candidates.set(route.model, [candidate]);
    } else {
      prior.push(candidate);
    }
    const priorWinner = winners.get(route.model);
    if (priorWinner) {
      console.warn(
        `[openaiProxy] route-map collision on model='${route.model}': keeping ${priorWinner.kind}:${priorWinner.workload}, ignoring ${route.kind}:${route.workload}`,
      );
      continue;
    }
    winners.set(route.model, { kind: route.kind, workload: route.workload });
    winner.set(route.model, entry);
  }
  return { winner, candidates };
}

function getRouteMap(resolved: ResolvedEnv): RouteMap {
  const sig = workloadRuntimeCacheSignature(resolved);
  const now = Date.now();
  if (routeMapCache?.sig === sig && now < routeMapCache.expiresAt) return routeMapCache.map;
  const map = buildRouteMap(resolved);
  routeMapCache = { sig, map, expiresAt: nextPeerExpiry(now) };
  return map;
}

export function __resetOpenAIProxyRouteMapCacheForTests(): void {
  routeMapCache = null;
  modelsResponseCache = null;
  routeMapBuildCount = 0;
  clusterRoutingOverrideForTests = null;
  knownPeerConfigPath = undefined;
  declaredModelSource = null;
  declaredModelSourceSignature = null;
  declaredBindingCache = null;
  coldPinQueueProbe = null;
  coldPinProbeSeq = 0;
  servingVerdictCache.clear();
  servingWarmingRecords.clear();
  servingWithdrawnRoutes.clear();
  servingReadinessSeam = null;
  for (const runtime of kvRuntimeByDataRoot.values()) {
    runtime.storage.close();
  }
  for (const runtime of responseCacheRuntimeByDataRoot.values()) {
    runtime.storage.close();
  }
  kvRuntimeByDataRoot.clear();
  responseCacheRuntimeByDataRoot.clear();
}

export function __setOpenAIProxyClusterRoutingForTests(input: {
  clusterPeers?: PeerNode[];
  peerSnapshots?: Map<string, workloadRuntime.PeerSnapshot>;
}): void {
  clusterRoutingOverrideForTests = {
    ...omitUndefined({ clusterPeers: input.clusterPeers }),
    ...omitUndefined({ peerSnapshots: input.peerSnapshots }),
  };
  routeMapCache = null;
  modelsResponseCache = null;
}

export function __getOpenAIProxyRouteMapBuildCountForTests(): number {
  return routeMapBuildCount;
}

export function __getOpenAIProxyKvFalseHitTotalForTests(resolved: ResolvedEnv): number {
  return kvRuntimeFor(resolved).storage.kv_false_hit_total;
}

export function __getOpenAIProxyKvReplayMismatchTotalForTests(resolved: ResolvedEnv): number {
  return kvRuntimeFor(resolved).storage.kv_replay_mismatch_total;
}

export function __getOpenAIProxyKvModelMismatchTotalForTests(resolved: ResolvedEnv): number {
  return kvRuntimeFor(resolved).storage.kv_model_mismatch_total;
}

export function __getOpenAIProxyResponseCacheHitTotalForTests(resolved: ResolvedEnv): number {
  return responseCacheRuntimeFor(resolved).storage.response_cache_hit_total;
}

export function __getOpenAIProxyResponseCacheMissTotalForTests(resolved: ResolvedEnv): number {
  return responseCacheRuntimeFor(resolved).storage.response_cache_miss_total;
}

export function __getOpenAIProxyResponseCacheEvictTotalForTests(resolved: ResolvedEnv): number {
  return responseCacheRuntimeFor(resolved).storage.response_cache_evict_total;
}

export function __getOpenAIProxyServingVerdictCacheSizeForTests(): number {
  return servingVerdictCache.size;
}

export function __getOpenAIProxyServingWarmingRecordCountForTests(): number {
  return servingWarmingRecords.size;
}

export function __getOpenAIProxySlotAllocatorInUseForTests(
  resolved: ResolvedEnv,
  workload: string,
): number {
  return slotAllocatorFor(kvRuntimeFor(resolved), workload).inUse().length;
}

function anthropicTranslationErrorResponse(error: unknown): Response {
  return Response.json(
    {
      error: {
        message: error instanceof Error ? error.message : "anthropic request translation failed",
        type: "anthropic_translation_error",
      },
    },
    { status: error instanceof AnthropicTranslationError ? error.statusCode : 400 },
  );
}

function responsesTranslationErrorResponse(error: unknown): Response {
  return Response.json(
    {
      error: {
        message: error instanceof Error ? error.message : "responses request translation failed",
        type: "responses_translation_error",
      },
    },
    { status: error instanceof ResponsesTranslationError ? error.statusCode : 400 },
  );
}

function declaresOversizedJsonBody(req: Request, maxBytes: number): boolean {
  const contentLength = req.headers.get("content-length");
  if (contentLength === null) return false;
  const parsedContentLength = Number.parseInt(contentLength, 10);
  return Number.isFinite(parsedContentLength) && parsedContentLength > maxBytes;
}

/**
 * Reads a JSON body without buffering past `maxBytes`: an over-cap declared
 * content-length is refused unread, and a streamed body is refused the moment
 * its running byte count passes the cap. A reader error propagates so each
 * caller keeps its own error mapping.
 */
export async function readBoundedJsonBodyText(
  req: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ kind: "ok"; text: string } | { kind: "too-large" }> {
  if (declaresOversizedJsonBody(req, maxBytes)) return { kind: "too-large" };
  if (req.body === null) return { kind: "ok", text: "" };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => undefined);
      return { kind: "too-large" };
    }
    chunks.push(next.value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", text: new TextDecoder().decode(bytes) };
}

async function anthropicMessagesContext(
  req: Request,
  resolved: ResolvedEnv,
  headers: Headers,
): Promise<ProxyContext | Response> {
  try {
    const read = await readBoundedJsonBodyText(req);
    if (read.kind === "too-large") {
      return new Response("Payload Too Large", { status: 413 });
    }
    const incoming = JSON.parse(read.text) as AnthropicMessagesRequest;
    const translated = translateAnthropicRequest(incoming);
    const translatedBodyText = JSON.stringify(translated);
    const translatedUrl = new URL(req.url);
    translatedUrl.pathname = "/v1/chat/completions";
    return {
      req,
      resolved,
      target: `${llamaEndpoint(resolved)}${translatedUrl.pathname}${translatedUrl.search}`,
      pathname: translatedUrl.pathname,
      search: translatedUrl.search,
      isAnthropic: true,
      anthropicModel: incoming.model,
      anthropicRequest: incoming,
      bodyText: translatedBodyText,
      init: {
        method: req.method,
        headers,
        body: translatedBodyText,
      },
    };
  } catch (error) {
    if (error instanceof AnthropicTranslationError || error instanceof SyntaxError) {
      return anthropicTranslationErrorResponse(error);
    }
    return anthropicTranslationErrorResponse(
      new AnthropicTranslationError("anthropic request translation failed"),
    );
  }
}

async function responsesApiContext(
  req: Request,
  resolved: ResolvedEnv,
  headers: Headers,
): Promise<ProxyContext | Response> {
  try {
    const read = await readBoundedJsonBodyText(req);
    if (read.kind === "too-large") {
      return new Response("Payload Too Large", { status: 413 });
    }
    const incoming = JSON.parse(read.text) as ResponsesApiRequest;
    const translated = translateResponsesRequest(incoming);
    const translatedBodyText = JSON.stringify(translated);
    const translatedUrl = new URL(req.url);
    translatedUrl.pathname = "/v1/chat/completions";
    return {
      req,
      resolved,
      target: `${llamaEndpoint(resolved)}${translatedUrl.pathname}${translatedUrl.search}`,
      pathname: translatedUrl.pathname,
      search: translatedUrl.search,
      isResponsesApi: true,
      responsesRequest: incoming,
      bodyText: translatedBodyText,
      init: {
        method: req.method,
        headers,
        body: translatedBodyText,
      },
    };
  } catch (error) {
    if (error instanceof ResponsesTranslationError || error instanceof SyntaxError) {
      return responsesTranslationErrorResponse(error);
    }
    return responsesTranslationErrorResponse(
      new ResponsesTranslationError("responses request translation failed"),
    );
  }
}

function proxyForwardHeaders(req: Request): Headers {
  const headers = new Headers();
  for (const [key, value] of req.headers.entries()) {
    const lower = key.toLowerCase();
    if (
      lower === "host" ||
      lower === "connection" ||
      lower === "content-length" ||
      lower === "authorization"
    ) {
      continue;
    }
    headers.set(key, value);
  }
  return headers;
}

async function parseIncoming(
  req: Request,
  resolved: ResolvedEnv,
): Promise<ProxyContext | Response> {
  const url = new URL(req.url);
  const headers = proxyForwardHeaders(req);
  if (url.pathname === "/v1/messages") {
    return await anthropicMessagesContext(req, resolved, headers);
  }
  if (url.pathname === "/v1/responses") {
    return await responsesApiContext(req, resolved, headers);
  }
  const fallbackTarget = `${llamaEndpoint(resolved)}${url.pathname}${url.search}`;
  return {
    req,
    resolved,
    target: fallbackTarget,
    pathname: url.pathname,
    search: url.search,
    isAnthropic: false,
    init: {
      method: req.method,
      headers,
    },
  };
}

const kvRuntimeByDataRoot = new Map<string, KvRuntime>();
const responseCacheRuntimeByDataRoot = new Map<string, ResponseCacheRuntime>();

function resolveKvDataRoot(resolved: ResolvedEnv): string {
  // KV state is rooted beside workload runtime files to avoid route-map cache churn on each KV write.
  const runtimeRoot = (resolved as Partial<ResolvedEnv>).LOCAL_AI_RUNTIME_DIR;
  if (typeof runtimeRoot === "string" && runtimeRoot.length > 0) return runtimeRoot;
  return join(homedir(), ".llamactl", "data");
}

function kvRuntimeFor(resolved: ResolvedEnv): KvRuntime {
  const dataRoot = resolveKvDataRoot(resolved);
  const cached = kvRuntimeByDataRoot.get(dataRoot);
  if (cached) return cached;
  const storage = openKvStorage(dataRoot);
  const runtime: KvRuntime = {
    storage,
    registry: new KvRegistry(storage),
    allocators: new Map(),
    slotClients: new Map(),
  };
  kvRuntimeByDataRoot.set(dataRoot, runtime);
  return runtime;
}

function responseCacheRuntimeFor(resolved: ResolvedEnv): ResponseCacheRuntime {
  const dataRoot = resolveKvDataRoot(resolved);
  const cached = responseCacheRuntimeByDataRoot.get(dataRoot);
  if (cached) return cached;
  const storage = openResponseCacheStorage(dataRoot);
  const runtime: ResponseCacheRuntime = {
    storage,
    registry: new ResponseCacheRegistry(storage),
  };
  responseCacheRuntimeByDataRoot.set(dataRoot, runtime);
  return runtime;
}

function slotAllocatorFor(runtime: KvRuntime, workload: string): SlotAllocator {
  let allocator = runtime.allocators.get(workload);
  if (!allocator) {
    allocator = new SlotAllocator(1);
    runtime.allocators.set(workload, allocator);
  }
  return allocator;
}

function slotClientFor(
  runtime: KvRuntime,
  workload: string,
  host: string,
  port: number,
  engine?: string,
): UpstreamSlotClient {
  const endpoint = `http://${host}:${String(port)}`;
  const cached = runtime.slotClients.get(workload);
  if (cached?.endpoint === endpoint) return cached.client;
  const client = new UpstreamSlotClient(
    endpoint,
    engine === "omlx" ? { engine: "omlx" } : undefined,
  );
  runtime.slotClients.set(workload, { endpoint, client });
  return client;
}

/** Integer value from an inline `<flag>=<value>` token, if any flag matches. */
function inlineFlagInteger(token: string, flags: readonly string[]): number | null {
  for (const flag of flags) {
    if (!token.startsWith(`${flag}=`)) continue;
    const value = token.slice(flag.length + 1);
    if (Number.isInteger(Number.parseInt(value, 10))) return Number.parseInt(value, 10);
  }
  return null;
}

/** First integer following one of `flags` (separate or inline form). */
function readIntegerAfterFlag(
  extraArgs: readonly string[],
  flags: readonly string[],
): number | null {
  for (let i = 0; i < extraArgs.length; i += 1) {
    const token = extraArgs[i];
    if (token === undefined) continue;
    if (flags.includes(token)) {
      const value = extraArgs[i + 1];
      if (value && Number.isInteger(Number.parseInt(value, 10))) {
        return Number.parseInt(value, 10);
      }
      continue;
    }
    const inline = inlineFlagInteger(token, flags);
    if (inline !== null) return inline;
  }
  return null;
}

function parseContextWindow(extraArgs: readonly string[] | undefined, fallback: number): number {
  if (!extraArgs || extraArgs.length === 0) return fallback;
  return readIntegerAfterFlag(extraArgs, ["-c", "--ctx-size"]) ?? fallback;
}

function quantBitsFromModelId(model: string): number {
  if (/Q8_0\.gguf$/i.test(model) || /(?:^|[-_/])q8(?:$|[-_/])/i.test(model)) return 8;
  if (/Q6_[A-Z0-9_]+\.gguf$/i.test(model) || /(?:^|[-_/])q6(?:$|[-_/])/i.test(model)) return 6;
  if (/Q5_[A-Z0-9_]+\.gguf$/i.test(model) || /(?:^|[-_/])q5(?:$|[-_/])/i.test(model)) return 5;
  if (/Q4_[A-Z0-9_]+\.gguf$/i.test(model) || /(?:^|[-_/])q4(?:$|[-_/])/i.test(model)) return 4;
  if (/Q3_[A-Z0-9_]+\.gguf$/i.test(model) || /(?:^|[-_/])q3(?:$|[-_/])/i.test(model)) return 3;
  if (/Q2_[A-Z0-9_]+\.gguf$/i.test(model) || /(?:^|[-_/])q2(?:$|[-_/])/i.test(model)) return 2;
  return 0;
}

function resolveRouteKvMetadata(context: ProxyContext): {
  model: string;
  workload: string;
  host: string;
  port: number;
  quantBits: number;
  ctxSize: number;
  workloadEpoch: string;
  slotDir: string;
} | null {
  const route = context.route;
  if (!route) return null;
  if (route.isPeer === true) return null;
  if (!isRouteKvEligible(route)) return null;

  const key = { name: route.workload };
  const workloadEpoch = readWorkloadEpoch(key, context.resolved);
  if (!workloadEpoch) return null;

  const state = readServerState(key, context.resolved);
  const modelHostState =
    route.kind === "ModelHost" ? readModelHostState(key, context.resolved) : null;
  const rel = state?.rel ?? route.model;
  const defaultCtx = Number.parseInt(ctxForModel(rel, context.resolved), 10);
  const ctxSize = parseContextWindow(
    state?.extraArgs,
    Number.isFinite(defaultCtx) ? defaultCtx : 32768,
  );
  const slotDir =
    route.kind === "ModelRun"
      ? (state?.slotSavePath ?? parseAbsoluteSlotSavePath(state?.extraArgs ?? []))
      : (modelHostState?.slotSavePath ?? null);
  if (slotDir === null) return null;
  return {
    model: route.model,
    workload: route.workload,
    host: route.host,
    port: route.port,
    quantBits: quantBitsFromModelId(rel),
    ctxSize,
    workloadEpoch,
    slotDir,
  };
}

export function isRouteKvEligible(route: {
  kind: "ModelRun" | "ModelHost";
  engine: string;
}): boolean {
  // llama-server (ModelRun/llamacpp) always participates in the proxy slot cache.
  if (route.kind === "ModelRun" && route.engine === "llamacpp") return true;
  // oMLX ModelHosts always participate too, symmetric with llama.cpp. The proxy
  // injects x_omlx_save_handle on the chat so the server records the prompt
  // token-ids and can serialize the slot on the subsequent save (L4). Activation
  // is guarded at runtime by the supports_save_handle capability probe
  // (/v1/slots/capabilities), so a server that can't save-by-handle is a no-op.
  if (route.kind === "ModelHost" && route.engine === "omlx") return true;
  return false;
}

function shouldUseKvPath(context: ProxyContext): boolean {
  return (
    context.req.method === "POST" &&
    context.pathname === "/v1/chat/completions" &&
    typeof context.bodyText === "string"
  );
}

function shouldUseResponseCachePath(context: ProxyContext): boolean {
  return (
    context.req.method === "POST" &&
    context.pathname === "/v1/chat/completions" &&
    typeof context.bodyText === "string"
  );
}

function responseCacheProtocolVariant(context: ProxyContext): "openai" | "anthropic" | "responses" {
  if (context.isAnthropic) return "anthropic";
  if (context.isResponsesApi) return "responses";
  return "openai";
}

function responseCacheBudgetBytes(): number {
  const raw = process.env["LLAMACTL_RESPONSE_CACHE_BUDGET_MB"];
  if (!raw) return 1024 * 1024 * 1024;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1024 * 1024 * 1024;
  return parsed * 1024 * 1024;
}

function responseCacheMaxEntryBytes(): number {
  const raw = process.env["LLAMACTL_RESPONSE_CACHE_MAX_ENTRY_MB"];
  if (!raw) return 8 * 1024 * 1024;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 8 * 1024 * 1024;
  return parsed * 1024 * 1024;
}

function responseCacheTtlMs(): number {
  const raw = process.env["LLAMACTL_RESPONSE_CACHE_TTL_HOURS"];
  if (!raw) return 24 * 60 * 60 * 1000;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 24 * 60 * 60 * 1000;
  return parsed * 60 * 60 * 1000;
}

function requestModel(parsedBody: unknown): string | null {
  if (!parsedBody || typeof parsedBody !== "object") return null;
  const maybeModel = (parsedBody as { model?: unknown }).model;
  return typeof maybeModel === "string" ? maybeModel : null;
}

async function cacheHitResponse(
  context: Pick<ProxyContext, "clientRequestedStream" | "route" | "isAnthropic" | "isResponsesApi">,
  entry: ResponseCacheEntry,
): Promise<Response> {
  const headers = new Headers();
  headers.set("content-type", entry.contentType);
  const cachedBody = new Response(new Uint8Array(entry.responseBody), {
    status: entry.statusCode,
    headers,
  });
  if (context.route?.engine === "omlx") {
    const synthesized = await maybeSynthesizeOmlxSseResponse(context, cachedBody);
    if (synthesized !== null) return synthesized;
  }
  if (entry.contentType.toLowerCase().startsWith("text/event-stream")) {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(new Uint8Array(entry.responseBody));
          controller.close();
        },
      }),
      {
        status: entry.statusCode,
        statusText: cachedBody.statusText,
        headers: cachedBody.headers,
      },
    );
  }
  return new Response(new Uint8Array(entry.responseBody), {
    status: entry.statusCode,
    headers,
  });
}

/**
 * Workload epoch used in the response-cache key:
 *  - local workloads use their tracked epoch (changes on restart);
 *  - peer routes have no local epoch, so key on a synthetic epoch
 *    (peer node + model id + the peer's boot token `revision`). The revision
 *    is the peer workload's runtime-record epoch when llamactl manages it,
 *    else its /v1/models `created` once two consecutive reads agree; it changes
 *    when the peer restarts — including a model/quant swap under the same
 *    alias — so the cache invalidates automatically. When a peer doesn't
 *    advertise a revision (older node / unreachable), the epoch falls back to
 *    node+model (today's behaviour: stable, no restart-invalidation).
 */
function responseCacheEpochForRoute(route: RoutedEntry, resolved: ResolvedEnv): string | null {
  const isPeer = "isPeer" in route && route.isPeer;
  if (!isPeer) return readWorkloadEpoch({ name: route.workload }, resolved);
  const peerRevision = "revision" in route && route.revision ? `:${route.revision}` : "";
  return `peer:${route.targetNodeId ?? route.workload}:${route.model}${peerRevision}`;
}

async function maybeResponseCacheLookup(context: ProxyContext): Promise<ProxyContext> {
  if (!shouldUseResponseCachePath(context)) return context;
  // Response-cache metadata is resolved independently of the KV *slot* path
  // (resolveRouteKvMetadata, local-only) so this can also cover cross-node peer
  // routes. The key needs a workload epoch for invalidation — see
  // responseCacheEpochForRoute.
  const route = context.route;
  if (!route || !isRouteKvEligible(route)) return context;
  const workloadEpoch = responseCacheEpochForRoute(route, context.resolved);
  if (!workloadEpoch) return context;
  let bodyText = context.bodyText;
  if (bodyText === undefined) return context;
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyText);
  } catch {
    return context;
  }
  if (!isDeterministic(parsedBody)) return context;
  const model = requestModel(parsedBody);
  if (!model) return context;
  context.clientRequestedStream ??= isRecord(parsedBody) && parsedBody["stream"] === true;
  // oMLX save-handle always forces stream:false upstream; normalize before
  // computing the cache key so stream:true and stream:false callers share an entry.
  if (
    route.kind === "ModelHost" &&
    route.engine === "omlx" &&
    isRecord(parsedBody) &&
    parsedBody["stream"] !== false
  ) {
    parsedBody["stream"] = false;
    bodyText = JSON.stringify(parsedBody);
    context.bodyText = bodyText;
    context.init = { ...context.init, body: bodyText };
  }
  const runtime = responseCacheRuntimeFor(context.resolved);
  const sha = canonicalRequestSha(bodyText);
  const protocolVariant = responseCacheProtocolVariant(context);
  const requestBodyBytes = Buffer.byteLength(bodyText, "utf8");
  context.responseCache = {
    runtime,
    sha,
    model,
    workload: route.workload,
    workloadEpoch,
    protocolVariant,
    deterministic: true,
    requestBodyBytes,
  };
  const lookup = {
    sha,
    model,
    workload: route.workload,
    workloadEpoch,
    protocolVariant,
  } as const;
  const hit = runtime.registry.findBySha(lookup);
  if (!hit) {
    runtime.storage.response_cache_miss_total += 1;
    return context;
  }
  if (Date.now() - hit.createdAt > responseCacheTtlMs()) {
    runtime.storage.safeWrite(() => runtime.registry.tryDelete(lookup));
    runtime.storage.response_cache_miss_total += 1;
    return context;
  }
  runtime.storage.response_cache_hit_total += 1;
  runtime.storage.safeWrite(() => {
    runtime.registry.bumpHit(lookup, Date.now());
  });
  context.responseCacheHit = await cacheHitResponse(context, hit);
  return context;
}

function shouldEnforceFirstTokenEquivalence(bodyText: string): boolean {
  try {
    const parsed = JSON.parse(bodyText) as { temperature?: unknown; seed?: unknown };
    if (typeof parsed.seed === "number" && Number.isFinite(parsed.seed)) return true;
    if (
      typeof parsed.temperature === "number" &&
      Number.isFinite(parsed.temperature) &&
      parsed.temperature > 0
    ) {
      // First-token checks are unstable under sampled decoding without a fixed seed.
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

const FIRST_RESPONSE_TOKEN_FINGERPRINT_CHARS = 20;

function normalizeFirstResponseToken(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, FIRST_RESPONSE_TOKEN_FINGERPRINT_CHARS);
}

function firstTokenFromContentPart(part: unknown): string | null {
  if (typeof part === "string") return normalizeFirstResponseToken(part);
  if (!part || typeof part !== "object") return null;
  const partText = (part as { text?: unknown }).text;
  if (typeof partText !== "string") return null;
  return normalizeFirstResponseToken(partText);
}

function firstTokenTextFromContent(content: unknown): string | null {
  if (typeof content === "string") return normalizeFirstResponseToken(content);
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    const token = firstTokenFromContentPart(part);
    if (token) return token;
  }
  return null;
}

function extractFirstResponseTokenFromJson(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const firstChoice: unknown = choices[0];
  if (!firstChoice || typeof firstChoice !== "object") return null;
  const message = (firstChoice as { message?: unknown }).message;
  if (message && typeof message === "object") {
    const content = (message as { content?: unknown }).content;
    const fromMessage = firstTokenTextFromContent(content);
    if (fromMessage) return fromMessage;
  }
  const delta = (firstChoice as { delta?: unknown }).delta;
  if (delta && typeof delta === "object") {
    const content = (delta as { content?: unknown }).content;
    return firstTokenTextFromContent(content);
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function collectToolCallEntries(toolCalls: unknown[], out: Record<string, string>): void {
  for (const rawCall of toolCalls) {
    if (!isRecord(rawCall)) continue;
    if (rawCall["type"] !== "function" || typeof rawCall["id"] !== "string") continue;
    const fn = rawCall["function"];
    if (!isRecord(fn) || typeof fn["name"] !== "string" || typeof fn["arguments"] !== "string")
      continue;
    out[rawCall["id"]] = JSON.stringify({
      id: rawCall["id"],
      type: "function",
      function: {
        name: fn["name"],
        arguments: fn["arguments"],
      },
    });
  }
}

function extractToolMapFromJson(payload: unknown): Record<string, string> {
  if (!isRecord(payload)) return {};
  const choices = payload["choices"];
  if (!Array.isArray(choices)) return {};
  const out: Record<string, string> = {};
  for (const choice of choices) {
    if (!isRecord(choice)) continue;
    const message = choice["message"];
    if (!isRecord(message)) continue;
    const toolCalls = message["tool_calls"];
    if (!Array.isArray(toolCalls)) continue;
    collectToolCallEntries(toolCalls, out);
  }
  return out;
}

function deriveSessionTitle(req: AnthropicMessagesRequest | undefined): string | undefined {
  if (!req) return undefined;
  const firstUser = req.messages.find((message) => message.role === "user");
  if (!firstUser) return undefined;
  if (typeof firstUser.content === "string") {
    const text = firstUser.content.trim();
    return text.length > 0 ? text.slice(0, 80) : undefined;
  }
  const text = firstUser.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  return text.length > 0 ? text.slice(0, 80) : undefined;
}

async function readFirstResponseToken(upstream: Response): Promise<string | null> {
  const contentType = upstream.headers.get("content-type");
  if (!contentType || !isJsonContentType(contentType)) return null;
  try {
    return extractFirstResponseTokenFromJson(await upstream.clone().json());
  } catch {
    return null;
  }
}

function basenameStripKvslot(path: string): string {
  const file = basename(path);
  return file.endsWith(".kvslot") ? file.slice(0, -".kvslot".length) : file;
}

function logSlotInjectionEvent(event: string, fields: Record<string, unknown>): void {
  // eslint-disable-next-line no-console -- Structured debug event consumed by tests and local diagnostics.
  console.debug(JSON.stringify({ event, ...fields }));
}

function prefixForRestoreEpoch(restoreEpoch: string): string {
  return `${restoreEpoch.slice(0, 8)}...`;
}

/**
 * User requests must not be able to supply oMLX vendor fields directly.
 * The proxy is the only trusted writer for `x_omlx_request_handle` and
 * `x_omlx_restore_epoch`; stripping at ingress preserves response-cache
 * locality while preventing stale or mismatched restore metadata from
 * replaying across requests.
 */
function stripUserSuppliedOmlxVendorFields(
  body: Record<string, unknown>,
  model: string,
  workload: string,
): boolean {
  const hadRequestHandle = Object.prototype.hasOwnProperty.call(body, "x_omlx_request_handle");
  const hadRestoreEpoch = Object.prototype.hasOwnProperty.call(body, "x_omlx_restore_epoch");
  const hadSaveHandle = Object.prototype.hasOwnProperty.call(body, "x_omlx_save_handle");
  if (!hadRequestHandle && !hadRestoreEpoch && !hadSaveHandle) return false;
  delete body["x_omlx_request_handle"];
  delete body["x_omlx_restore_epoch"];
  delete body["x_omlx_save_handle"];
  logSlotInjectionEvent("slot_injection_user_supplied_stripped", {
    model,
    workload,
    had_handle: hadRequestHandle,
    had_epoch: hadRestoreEpoch,
    had_save_handle: hadSaveHandle,
  });
  return true;
}

function injectVendorFields(
  body: Record<string, unknown>,
  fields: { x_omlx_request_handle: string; x_omlx_restore_epoch: string },
): boolean {
  const hadRequestHandle = Object.prototype.hasOwnProperty.call(body, "x_omlx_request_handle");
  const hadRestoreEpoch = Object.prototype.hasOwnProperty.call(body, "x_omlx_restore_epoch");
  body["x_omlx_request_handle"] = fields.x_omlx_request_handle;
  body["x_omlx_restore_epoch"] = fields.x_omlx_restore_epoch;
  return hadRequestHandle || hadRestoreEpoch;
}

async function maybeInjectOmlxRestoreBind(
  context: ProxyContext,
  slotClient: UpstreamSlotClient,
  workload: string,
  model: string,
  hitSha: string,
  upstreamSlotFile: string,
  restoreEpoch: string | null,
): Promise<void> {
  if (restoreEpoch === null || context.bodyText === undefined) {
    logSlotInjectionEvent("slot_injection_skipped", {
      workload,
      model,
      reason: "no_restore_epoch",
    });
    return;
  }
  const handleSupported = await slotClient.supportsRequestHandle();
  if (!handleSupported) {
    logSlotInjectionEvent("slot_injection_skipped", {
      workload,
      model,
      reason: "capability_missing",
    });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(context.bodyText);
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  const userValue = parsed["x_omlx_request_handle"];
  const overwritten = injectVendorFields(parsed, {
    x_omlx_request_handle: basenameStripKvslot(upstreamSlotFile),
    x_omlx_restore_epoch: restoreEpoch,
  });
  if (overwritten) {
    logSlotInjectionEvent("slot_injection_overwrote_user_field", {
      workload,
      model,
      had_user_value: userValue !== undefined,
      user_value_len: typeof userValue === "string" ? userValue.length : 0,
      proxy_value_prefix: prefixForRestoreEpoch(restoreEpoch),
    });
  }
  const injectedBody = JSON.stringify(parsed);
  context.bodyText = injectedBody;
  context.init = {
    ...context.init,
    body: injectedBody,
  };
  logSlotInjectionEvent("slot_injection_applied", {
    workload,
    model,
    request_handle: basenameStripKvslot(upstreamSlotFile),
    restore_epoch_prefix: prefixForRestoreEpoch(restoreEpoch),
  });
}

/**
 * Inject the save-intent handle on a save-eligible oMLX chat (L4). The handle is
 * this request's sha, which becomes the slot filename on save (`<sha>.kvslot` ->
 * server request_handle=sha), so the server records the prompt token-ids under it
 * and can serialize the slot when the proxy later calls save. Forces non-stream
 * (streaming never records). Gated on the upstream advertising supports_save_handle.
 */
async function maybeInjectOmlxSaveHandle(
  context: ProxyContext,
  slotClient: UpstreamSlotClient,
  workload: string,
  model: string,
  sha: string,
): Promise<void> {
  if (context.bodyText === undefined) return;
  if (!(await slotClient.supportsSaveHandle())) {
    logSlotInjectionEvent("save_handle_skipped", { workload, model, reason: "capability_missing" });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(context.bodyText);
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  // Capture original stream intent before overwriting it.
  // The response-cache lookup may already have normalized stream:false to unify
  // the cache key for oMLX.
  context.clientRequestedStream ??= parsed["stream"] === true;
  parsed["x_omlx_save_handle"] = sha;
  parsed["stream"] = false;
  const injectedBody = JSON.stringify(parsed);
  context.bodyText = injectedBody;
  context.init = { ...context.init, body: injectedBody };
  logSlotInjectionEvent("save_handle_injected", { workload, model, request_handle: sha });
}

interface OpenAiChatChunkChoice {
  index: number;
  delta: Record<string, unknown>;
  finish_reason: string | null;
}

interface OpenAiChatChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: OpenAiChatChunkChoice[];
  usage?: unknown;
}

/**
 * Convert a non-streamed OpenAI chat-completion JSON body into a valid
 * text/event-stream body. Used on the oMLX save-handle path: the proxy
 * forced the upstream to stream:false so it could persist the slot, but
 * the client originally asked for SSE. The output emits one or more
 * `data: {chat.completion.chunk ...}` events carrying role + content (and
 * a final chunk with finish_reason), then `data: [DONE]\n\n`. Preserves
 * id, model, and usage where present. Scoped to the OpenAI completion
 * format (not Anthropic).
 */
interface SseHeader {
  id: string;
  created: number;
  model: string;
}

function sseHeaderFromCompletion(completion: Record<string, unknown>): SseHeader {
  const id = typeof completion["id"] === "string" ? completion["id"] : "chatcmpl-stream";
  const created =
    typeof completion["created"] === "number"
      ? completion["created"]
      : Math.floor(Date.now() / 1000);
  const model = typeof completion["model"] === "string" ? completion["model"] : "unknown";
  return { id, created, model };
}

function buildChoiceDelta(
  message: Record<string, unknown>,
  content: string,
): Record<string, unknown> {
  const role = typeof message["role"] === "string" ? message["role"] : "assistant";
  const delta: Record<string, unknown> = { role };
  if (content.length > 0) delta["content"] = content;
  if (Array.isArray(message["tool_calls"])) delta["tool_calls"] = message["tool_calls"];
  return delta;
}

function chunksForChoice(header: SseHeader, choice: unknown, fallbackIndex: number): string[] {
  if (!isRecord(choice)) return [];
  const idx = typeof choice["index"] === "number" ? choice["index"] : fallbackIndex;
  const message = isRecord(choice["message"]) ? choice["message"] : {};
  const content = typeof message["content"] === "string" ? message["content"] : "";
  const finishReason =
    typeof choice["finish_reason"] === "string" ? choice["finish_reason"] : "stop";
  const roleChunk: OpenAiChatChunk = {
    id: header.id,
    object: "chat.completion.chunk",
    created: header.created,
    model: header.model,
    choices: [{ index: idx, delta: buildChoiceDelta(message, content), finish_reason: null }],
  };
  const stopChunk: OpenAiChatChunk = {
    id: header.id,
    object: "chat.completion.chunk",
    created: header.created,
    model: header.model,
    choices: [{ index: idx, delta: {}, finish_reason: finishReason }],
  };
  return [`data: ${JSON.stringify(roleChunk)}\n\n`, `data: ${JSON.stringify(stopChunk)}\n\n`];
}

function jsonCompletionToSse(json: unknown): string {
  const completion = isRecord(json) ? json : {};
  const header = sseHeaderFromCompletion(completion);
  const rawChoices: unknown[] = Array.isArray(completion["choices"])
    ? (completion["choices"] as unknown[])
    : [];

  const lines: string[] = [];

  if (rawChoices.length === 0) {
    const empty: OpenAiChatChunk = {
      id: header.id,
      object: "chat.completion.chunk",
      created: header.created,
      model: header.model,
      choices: [],
    };
    lines.push(`data: ${JSON.stringify(empty)}\n\n`);
  }

  for (const [i, choice] of rawChoices.entries()) {
    lines.push(...chunksForChoice(header, choice, i));
  }

  const usage = completion["usage"];
  if (usage !== undefined && usage !== null) {
    const usageChunk: OpenAiChatChunk = {
      id: header.id,
      object: "chat.completion.chunk",
      created: header.created,
      model: header.model,
      choices: [],
      usage,
    };
    lines.push(`data: ${JSON.stringify(usageChunk)}\n\n`);
  }

  lines.push("data: [DONE]\n\n");
  return lines.join("");
}

/**
 * If the client originally requested SSE (oMLX save-handle path forced the
 * upstream to non-stream so the KV save could persist) and the upstream
 * returned a 200 application/json chat completion that is not an error
 * envelope, convert it to a text/event-stream response so the client's
 * OpenAI SDK sees the event shape it asked for. Returns null when no
 * synthesis should happen and the caller should pass through normally.
 */
async function maybeSynthesizeOmlxSseResponse(
  context: Pick<
    ProxyContext,
    | "clientRequestedStream"
    | "route"
    | "isAnthropic"
    | "isResponsesApi"
    | "responseCache"
    | "responseCacheCanonicalBody"
  >,
  upstream: Response,
): Promise<Response | null> {
  if (context.clientRequestedStream !== true) return null;
  if (context.isAnthropic === true) return null;
  if (context.isResponsesApi === true) return null;
  if (upstream.status !== 200) return null;
  const contentType = upstream.headers.get("content-type");
  if (!isJsonContentType(contentType)) return null;
  let json: unknown;
  try {
    json = await upstream.clone().json();
  } catch {
    return null;
  }
  if (isRecord(json) && json["error"] !== undefined && json["error"] !== null) return null;
  if (
    context.route?.engine === "omlx" &&
    context.responseCache &&
    context.responseCacheCanonicalBody === undefined
  ) {
    context.responseCacheCanonicalBody = new TextEncoder().encode(JSON.stringify(json));
  }
  // #367: the reply is read once via the clone, so cancel the original copy
  // instead of keeping an unread body alive until GC.
  await discardUpstreamBody(upstream);
  const sseBody = jsonCompletionToSse(json);
  const respHeaders = sanitizedResponseHeaders(upstream);
  respHeaders.set("content-type", "text/event-stream");
  respHeaders.delete("content-length");
  return new Response(sseBody, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });
}

export function __jsonCompletionToSseForTests(json: unknown): string {
  return jsonCompletionToSse(json);
}

export async function __maybeSynthesizeOmlxSseResponseForTests(
  context: { clientRequestedStream?: boolean; isAnthropic?: boolean; isResponsesApi?: boolean },
  upstream: Response,
): Promise<Response | null> {
  return await maybeSynthesizeOmlxSseResponse(context, upstream);
}

function buildKvRequestState(
  metadata: ReturnType<typeof resolveRouteKvMetadata> & object,
  runtime: KvRuntime,
  sha: string,
  prefixMetric: number,
  enforceFirstTokenEquivalence: boolean,
  overrides?: Partial<KvRequestState>,
): KvRequestState {
  return {
    runtime,
    workload: metadata.workload,
    slotDir: metadata.slotDir,
    host: metadata.host,
    port: metadata.port,
    quantBits: metadata.quantBits,
    ctxSize: metadata.ctxSize,
    workloadEpoch: metadata.workloadEpoch,
    sha,
    prefixMetric,
    shouldPersist: false,
    warmHitSha: null,
    warmHitUpstreamSlotFile: null,
    warmHitLease: null,
    warmHitExpectedFirstResponseToken: null,
    enforceFirstTokenEquivalence,
    ...overrides,
  };
}

type WarmHitReplay =
  | { kind: "none" }
  | { kind: "mismatch" }
  | { kind: "replayed"; sha: string; prefixMetric: number };

/**
 * For Anthropic requests whose warm hit recorded a tool map, re-translate
 * the request with the exact recorded tool-call bytes and swap the proxy
 * body to the replay text. `mismatch` means the replayed bytes no longer
 * hash to the hit's sha — the caller must abandon (and drop) the hit.
 */
function applyAnthropicToolMapReplay(
  context: ProxyContext,
  runtime: KvRuntime,
  hit: NonNullable<ReturnType<typeof longestPrefixLookup>>,
  workload: string,
): WarmHitReplay {
  if (
    !context.isAnthropic ||
    !context.anthropicRequest ||
    (hit.extFlags & EXT_FLAG_TOOL_MAP) === 0
  ) {
    return { kind: "none" };
  }
  const trailer = readTrailer(hit.upstreamSlotFile);
  const toolMap = trailer?.toolMap;
  if (!toolMap || Object.keys(toolMap).length === 0) return { kind: "none" };

  const replayBodyText = JSON.stringify(
    translateAnthropicRequest(context.anthropicRequest, { toolMap }),
  );
  const replaySha = boundaryNaiveBytePrefixSha(replayBodyText);
  if (replaySha !== hit.sha) {
    runtime.storage.kv_replay_mismatch_total += 1;
    console.warn(
      JSON.stringify({
        event: "kv_replay_mismatch",
        workload,
        expected: hit.sha,
        got: replaySha,
      }),
    );
    return { kind: "mismatch" };
  }
  context.bodyText = replayBodyText;
  context.init = {
    ...context.init,
    body: replayBodyText,
  };
  return {
    kind: "replayed",
    sha: replaySha,
    prefixMetric: Buffer.byteLength(replayBodyText, "utf8"),
  };
}

async function applyWarmKvHit(
  context: ProxyContext,
  metadata: NonNullable<ReturnType<typeof resolveRouteKvMetadata>>,
  runtime: KvRuntime,
  hit: NonNullable<ReturnType<typeof longestPrefixLookup>>,
  sha: string,
  prefixMetric: number,
  enforceFirstTokenEquivalence: boolean,
): Promise<ProxyContext | null> {
  const reserveState = { reserved: false };
  const reserveWrite = runtime.storage.safeWrite(() => {
    reserveState.reserved = runtime.registry.reserve(hit.sha);
  });
  if (!reserveWrite.ok || !reserveState.reserved) return null;
  const lease = slotAllocatorFor(runtime, metadata.workload).acquire();
  if (!lease) {
    runtime.storage.safeWrite(() => runtime.registry.release(hit.sha));
    return null;
  }
  const slotClient = slotClientFor(
    runtime,
    metadata.workload,
    metadata.host,
    metadata.port,
    context.route?.engine,
  );
  const restore = await slotClient.restore(
    lease.slotId,
    basename(hit.upstreamSlotFile),
    context.route?.engine === "omlx" ? { model: metadata.model } : undefined,
  );
  const activateState = { activated: false };
  const activateWrite = runtime.storage.safeWrite(() => {
    activateState.activated = runtime.registry.activate(hit.sha);
  });
  if (!(activateWrite.ok && restore.ok && activateState.activated)) {
    runtime.storage.safeWrite(() => runtime.registry.release(hit.sha));
    lease.release();
    if (!restore.ok)
      runtime.storage.safeWrite(() => runtime.registry.delete(hit.sha, hit.upstreamSlotFile));
    return null;
  }
  const replay = applyAnthropicToolMapReplay(context, runtime, hit, metadata.workload);
  if (replay.kind === "mismatch") {
    runtime.storage.safeWrite(() => runtime.registry.release(hit.sha));
    lease.release();
    runtime.storage.safeWrite(() => runtime.registry.tryDelete(hit.sha, hit.upstreamSlotFile));
    return null;
  }
  const effectiveSha = replay.kind === "replayed" ? replay.sha : sha;
  const effectivePrefixMetric = replay.kind === "replayed" ? replay.prefixMetric : prefixMetric;
  await maybeInjectOmlxRestoreBind(
    context,
    slotClient,
    metadata.workload,
    metadata.model,
    hit.sha,
    hit.upstreamSlotFile,
    restore.restore_epoch,
  );
  // Best-effort recency/analytics bump — must never throw past this point, or
  // the lease acquired above would be skipped from context.kv (below) and
  // orphaned (releaseWarmHitLease short-circuits on `!kv`), permanently
  // disabling the single-slot allocator. Mirror the response-cache sibling.
  runtime.storage.safeWrite(() => {
    runtime.registry.bumpHit(hit.sha, Date.now());
  });
  context.kv = buildKvRequestState(
    metadata,
    runtime,
    effectiveSha,
    effectivePrefixMetric,
    enforceFirstTokenEquivalence,
    {
      warmHitSha: hit.sha,
      warmHitUpstreamSlotFile: hit.upstreamSlotFile,
      warmHitLease: lease,
      warmHitExpectedFirstResponseToken: hit.firstResponseToken,
    },
  );
  return context;
}

async function maybeKvLookup(context: ProxyContext): Promise<ProxyContext> {
  if (!shouldUseKvPath(context)) return context;
  const metadata = resolveRouteKvMetadata(context);
  if (!metadata) return context;
  const runtime = kvRuntimeFor(context.resolved);
  const bodyText = context.bodyText;
  if (bodyText === undefined) return context;
  const enforceFirstTokenEquivalence = shouldEnforceFirstTokenEquivalence(bodyText);
  const prefixMetric = Buffer.byteLength(bodyText, "utf8");
  const sha = boundaryNaiveBytePrefixSha(bodyText);

  // Phase 6 is boundary-naive: use byte length as both byte prefix and token guard until token accounting lands.
  let hit = longestPrefixLookup(runtime.registry, {
    candidatePrefixes: [{ sha, prefixByteLength: prefixMetric, tokenCount: prefixMetric }],
    workload: metadata.workload,
    quantBits: metadata.quantBits,
    ctxSize: metadata.ctxSize,
    workloadEpoch: metadata.workloadEpoch,
  });

  if (hit && hit.model !== null && hit.model !== metadata.model) {
    runtime.storage.kv_model_mismatch_total += 1;
    console.warn(
      JSON.stringify({
        event: "kv_model_mismatch",
        workload: metadata.workload,
        sha: hit.sha,
        expected: hit.model,
        got: metadata.model,
      }),
    );
    hit = null;
  }

  if (hit) {
    const warmResult = await applyWarmKvHit(
      context,
      metadata,
      runtime,
      hit,
      sha,
      prefixMetric,
      enforceFirstTokenEquivalence,
    );
    if (warmResult) return warmResult;
  }

  // L4: cold-miss path for a save-eligible oMLX route — inject the save handle
  // (= this request's sha, which becomes the slot filename on save) so the server
  // records the prompt token-ids for the upcoming save. No-op for llama.cpp.
  if (context.route?.engine === "omlx") {
    const saveSlotClient = slotClientFor(
      runtime,
      metadata.workload,
      metadata.host,
      metadata.port,
      context.route.engine,
    );
    await maybeInjectOmlxSaveHandle(
      context,
      saveSlotClient,
      metadata.workload,
      metadata.model,
      sha,
    );
  }

  context.kv = {
    runtime,
    workload: metadata.workload,
    model: metadata.model,
    slotDir: metadata.slotDir,
    host: metadata.host,
    port: metadata.port,
    quantBits: metadata.quantBits,
    ctxSize: metadata.ctxSize,
    workloadEpoch: metadata.workloadEpoch,
    sha,
    prefixMetric,
    shouldPersist: true,
    warmHitSha: null,
    warmHitUpstreamSlotFile: null,
    warmHitLease: null,
    warmHitExpectedFirstResponseToken: null,
    enforceFirstTokenEquivalence,
  };
  return context;
}

/** True when a 200 JSON body is actually an error envelope (never cached). */
function isErrorEnvelope(bodyBytes: Uint8Array, responseCache: ResponseCacheRequestState): boolean {
  try {
    const parsed = JSON.parse(Buffer.from(bodyBytes).toString("utf8")) as { error?: unknown };
    if (typeof parsed === "object" && parsed.error) {
      console.warn(
        JSON.stringify({
          event: "response_cache_skip_error_envelope",
          sha: responseCache.sha,
          model: responseCache.model,
        }),
      );
      return true;
    }
  } catch {
    // Invalid JSON responses are still replayed but not cached as JSON envelopes.
  }
  return false;
}

/** True when an SSE body carries a terminal marker (partial streams are never cached). */
function isCompleteSseBody(
  bodyBytes: Uint8Array,
  responseCache: ResponseCacheRequestState,
): boolean {
  const sseBody = Buffer.from(bodyBytes).toString("utf8");
  const hasOpenAiDone = sseBody.includes("data: [DONE]\n");
  const hasAnthropicDone = sseBody.includes("event: message_stop");
  if (!hasOpenAiDone && !hasAnthropicDone) {
    console.warn(
      JSON.stringify({
        event: "response_cache_skip_partial_sse",
        sha: responseCache.sha,
        model: responseCache.model,
      }),
    );
    return false;
  }
  return true;
}

async function shouldCacheSseResponse(
  context: ProxyContext,
  upstream: Response,
  bodyBytes: Uint8Array,
  responseCache: ResponseCacheRequestState,
): Promise<boolean> {
  if (context.isAnthropic) {
    // Fail closed: a translated Anthropic SSE body always carries a fabricated
    // message_stop, so the shape check below cannot detect truncation. Without
    // a registered completion signal we must not cache.
    const completion = anthropicStreamCompletionByResponse.get(upstream);
    const anthropicCompletion =
      completion === undefined ? false : await completion.catch(() => false);
    if (!anthropicCompletion) {
      console.warn(
        JSON.stringify({
          event: "response_cache_skip_partial_sse",
          sha: responseCache.sha,
          model: responseCache.model,
        }),
      );
      return false;
    }
  }
  return isCompleteSseBody(bodyBytes, responseCache);
}

/** A body read under the entry cap, or the chunks so far plus the live reader. */
type BoundedBodyRead =
  | { kind: "complete"; bytes: Uint8Array<ArrayBuffer> }
  | { kind: "over"; reader: ReadableStreamDefaultReader<Uint8Array>; prefix: Uint8Array[] };

// The backing buffer is narrowed to ArrayBuffer so the bytes stay a valid BodyInit.
function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * #367: read a body up to `maxBytes` without buffering past the cap. Over the
 * cap the caller gets the chunks read so far plus the still-locked reader, so
 * the rest can keep flowing to the client. A reader error propagates unchanged,
 * the way an `arrayBuffer()` rejection did, so caller-side lease cleanup runs.
 */
async function readResponseBodyWithin(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<BoundedBodyRead> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) return { kind: "complete", bytes: concatChunks(chunks, total) };
    chunks.push(next.value);
    total += next.value.byteLength;
    if (total > maxBytes) return { kind: "over", reader, prefix: chunks };
  }
}

/**
 * #367: hand the client the prefix that was already read, then the rest of the
 * upstream. `cancel` reaches abortUpstreamOnBodyCancel's cancel, which aborts
 * the fetch, so a client cancel still tears down the upstream.
 */
function streamBodyRemainder(
  prefix: readonly Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      for (const chunk of prefix) controller.enqueue(chunk);
    },
    async pull(controller): Promise<void> {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason: unknown): void {
      void reader.cancel(reason).catch(() => undefined);
    },
  });
}

/**
 * #367: the replay body of a cache miss, or a passthrough Response when the
 * body must not be buffered at all. A miss whose decision depends only on the
 * upstream status and headers (non-200, non-deterministic, non-cacheable type,
 * or an entry cap already smaller than the request) is returned unread, and a
 * body that grows past the cap stops being read at the cap: neither is buffered
 * to EOF any more, and neither is cached. The oMLX synthesized-SSE path already
 * holds the canonical body in memory, so it keeps the full read.
 */
async function readResponseCacheMissBody(
  upstream: Response,
  responseCache: ResponseCacheRequestState,
  canonicalBody: Uint8Array | undefined,
): Promise<Uint8Array<ArrayBuffer> | Response> {
  if (canonicalBody !== undefined) return new Uint8Array(await upstream.arrayBuffer());

  const contentType = upstream.headers.get("content-type") ?? "";
  const cacheableType =
    isJsonContentType(contentType) || contentType.toLowerCase().startsWith("text/event-stream");
  if (
    upstream.status !== 200 ||
    !responseCache.deterministic ||
    !cacheableType ||
    upstream.body === null
  ) {
    return upstream;
  }

  const maxBody = responseCacheMaxEntryBytes() - responseCache.requestBodyBytes;
  if (maxBody < 0) return upstream;

  const read = await readResponseBodyWithin(upstream.body, maxBody);
  if (read.kind === "complete") return read.bytes;

  console.warn(
    JSON.stringify({
      event: "response_cache_skip_oversized",
      sha: responseCache.sha,
      model: responseCache.model,
    }),
  );
  return new Response(streamBodyRemainder(read.prefix, read.reader), {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}

async function maybePersistResponseCache(
  context: ProxyContext,
  upstream: Response,
): Promise<Response> {
  const responseCache = context.responseCache;
  if (!responseCache) return upstream;
  if (context.responseCacheHit) return upstream;

  const contentType = upstream.headers.get("content-type") ?? "";
  const replayBodyOrPassthrough = await readResponseCacheMissBody(
    upstream,
    responseCache,
    context.responseCacheCanonicalBody,
  );
  if (replayBodyOrPassthrough instanceof Response) return replayBodyOrPassthrough;
  const replayBody = replayBodyOrPassthrough;
  const persistedBody = context.responseCacheCanonicalBody ?? replayBody;
  const persistedContentType = context.responseCacheCanonicalBody
    ? "application/json"
    : contentType;
  const isJson = isJsonContentType(persistedContentType);
  const isSse = persistedContentType.toLowerCase().startsWith("text/event-stream");
  const cacheableType = isJson || isSse;
  const replay = new Response(replayBody, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
  if (upstream.status !== 200 || !responseCache.deterministic || !cacheableType) return replay;
  if (isJson && isErrorEnvelope(persistedBody, responseCache)) return replay;
  if (isSse && !(await shouldCacheSseResponse(context, upstream, persistedBody, responseCache))) {
    return replay;
  }

  const totalBytes = responseCache.requestBodyBytes + persistedBody.byteLength;
  if (totalBytes > responseCacheMaxEntryBytes()) return replay;

  const now = Date.now();
  const wrote = responseCache.runtime.storage.safeWrite(() => {
    responseCache.runtime.registry.insert({
      sha: responseCache.sha,
      model: responseCache.model,
      workload: responseCache.workload,
      workloadEpoch: responseCache.workloadEpoch,
      protocolVariant: responseCache.protocolVariant,
      contentType: persistedContentType,
      statusCode: upstream.status,
      responseBody: persistedBody,
      requestBodyBytes: responseCache.requestBodyBytes,
      responseBodyBytes: persistedBody.byteLength,
      createdAt: now,
      lastUsed: now,
      hits: 0,
    });
  });
  if (!wrote.ok) return replay;

  try {
    const eviction = runResponseCacheEvictionIfOverBudget(
      responseCache.runtime.registry,
      responseCacheBudgetBytes(),
      now,
    );
    responseCache.runtime.storage.response_cache_evict_total += eviction.deleted.length;
  } catch (error) {
    // The body was already read and the replay built; an eviction-sweep DB
    // failure must not cost the served response. Degrade by skipping eviction.
    warnResponseCacheStageFailure("persist", error);
  }
  return replay;
}

function releaseWarmHitLease(context: ProxyContext): void {
  const kv = context.kv;
  if (!kv) return;
  const warmHitSha = kv.warmHitSha;
  const warmHitLease = kv.warmHitLease;
  kv.warmHitSha = null;
  kv.warmHitUpstreamSlotFile = null;
  kv.warmHitLease = null;
  if (warmHitSha) kv.runtime.storage.safeWrite(() => kv.runtime.registry.release(warmHitSha));
  warmHitLease?.release();
}

/**
 * #280 D-2: 503 for an exact pin (rel or catalog id) of a declared-unavailable
 * catalog row, or null when the request keeps the #306 / default-endpoint
 * paths. Live routes for the rel and default-target ids (by rel, or by
 * catalog id whose rel is a default id) are exempt.
 */
function declaredUnavailableRejectionFor(model: string, resolved: ResolvedEnv): Response | null {
  const defaults = defaultTargetModelIds(resolved);
  if (defaults.has(model)) return null;
  const { byRel, relByCatalogId } = declaredUnavailableModels(resolved);
  const rel = byRel.has(model) ? model : relByCatalogId.get(model);
  if (rel === undefined || defaults.has(rel)) return null;
  if (getRouteMap(resolved).winner.has(rel)) return null;
  const entry = byRel.get(rel);
  if (!entry) return null;
  return modelUnavailableResponse(model, {
    reason: "model-unavailable",
    availabilityReason: entry.reason,
  });
}

/**
 * #280 DF-07: validated declared-model entries from the registered
 * source. A throwing source or schema-invalid rows degrade to "no
 * declarations" so a malformed declared catalog cannot fail a request.
 */
export function validatedDeclaredModelEntries(): DeclaredModelEntryV1[] {
  if (declaredModelSource === null) return [];
  let raw: readonly unknown[];
  try {
    raw = declaredModelSource();
  } catch {
    return [];
  }
  const entries: DeclaredModelEntryV1[] = [];
  for (const item of raw) {
    const parsed = DeclaredModelEntryV1Schema.safeParse(item);
    if (parsed.success) entries.push(parsed.data);
  }
  return entries;
}

function declaredModelEntries(): DeclaredModelEntryV1[] {
  const entries = validatedDeclaredModelEntries();
  entries.sort((a, b) => {
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return a.workload.localeCompare(b.workload);
  });
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}

type QueueProbeProjection =
  | { kind: "would_queue"; queue_depth: number; max_wait_ms: number }
  | { kind: "would_refuse"; reason: string; retry_after_ms: number | null };

function projectQueueProbe(probe: ColdPinQueueProbe): QueueProbeProjection {
  return probe.kind === "would_queue"
    ? { kind: "would_queue", queue_depth: probe.queueDepth, max_wait_ms: probe.maxWaitMs }
    : { kind: "would_refuse", reason: probe.reason, retry_after_ms: probe.retryAfterMs };
}

function nonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function maxCompletionTokensFromBody(bodyText: string | undefined): number {
  try {
    const parsed = JSON.parse(bodyText ?? "") as {
      max_completion_tokens?: unknown;
      max_tokens?: unknown;
    };
    return (
      nonNegativeSafeInt(parsed.max_completion_tokens) ?? nonNegativeSafeInt(parsed.max_tokens) ?? 0
    );
  } catch {
    return 0;
  }
}

/**
 * #281 DF-08: hypothetical queue probe field for the declared 503. Returns `{}`
 * on the default path (no config, so no body parse) or when anything throws, so
 * a broken policy never fails a request. Sync: no await, no scheduling.
 */
function queueProbeFieldFor(
  entry: DeclaredModelEntryV1,
  bodyText: string | undefined,
): Partial<{ queue_probe: QueueProbeProjection }> {
  const config = coldPinQueueProbe;
  if (config === null) return {};
  try {
    const bytes = Buffer.byteLength(bodyText ?? "", "utf8");
    const maxCompletionTokens = maxCompletionTokensFromBody(bodyText);
    const probe = probeColdPinQueue({
      ...config,
      entry,
      probeId: String(++coldPinProbeSeq),
      bytes,
      maxCompletionTokens,
    });
    return { queue_probe: projectQueueProbe(probe) };
  } catch {
    return {};
  }
}

/**
 * #280 DF-07: the declared-not-loaded 503 body. Shared by the route-miss
 * rejection and the warming-only rejection. `disabled`/`unavailable` map to
 * `model_unavailable`, the same never-loadable class as the #549 catalog
 * rejections; `cold`/`loading`/`draining` map to `model_not_loaded`. No
 * Retry-After: readiness changes when the declaration or readiness changes,
 * not on a timer.
 */
function declaredNotLoadedResponse(
  model: string,
  entry: DeclaredModelEntryV1,
  bodyText: string | undefined,
): Response {
  const type =
    entry.state === "disabled" || entry.state === "unavailable"
      ? "model_unavailable"
      : "model_not_loaded";
  return Response.json(
    {
      error: {
        message: `model '${model}' is declared but not loaded (state: ${entry.state})`,
        type,
        code: type,
        param: "model",
        state: entry.state,
        auto_load_eligible: entry.autoLoadEligible,
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        ...queueProbeFieldFor(entry, bodyText),
      },
    },
    { status: 503 },
  );
}

/**
 * #280 DF-07: 503 for an exact pin of a declared model that is not
 * loaded, or null when the request keeps the #306 / default-endpoint
 * paths. Default-target ids, ids with a live route, undeclared models
 * and `ready` entries are exempt — a ready declaration with no route
 * is still just unrouted.
 *
 * `disabled`/`unavailable` map to `model_unavailable`, the same
 * never-loadable class as the #549 catalog rejections: the declaration
 * says no load can be scheduled, so the client must not treat the pin
 * as a transient not-yet-loaded state. `cold`/`loading`/`draining`
 * map to `model_not_loaded`. No Retry-After: readiness changes when
 * the declaration changes, not on a timer.
 *
 * #281 DF-08: when a cold-pin queue probe is configured, an opt-in,
 * hypothetical `queue_probe` field reports what the queue policy would do
 * with this request; absent config leaves the body byte-identical.
 */
function declaredNotLoadedRejectionFor(
  model: string,
  resolved: ResolvedEnv,
  bodyText: string | undefined,
): Response | null {
  if (defaultTargetModelIds(resolved).has(model)) return null;
  if (getRouteMap(resolved).winner.has(model)) return null;
  const entry = declaredModelEntries().find((candidate) => candidate.id === model);
  if (entry === undefined || entry.state === "ready") return null;
  return declaredNotLoadedResponse(model, entry, bodyText);
}

// Warming may change without a route-map update. Both ready and loading
// entries keep the same owner; the serving probe still controls admission.
function declaredBindingCacheKey(resolved: ResolvedEnv): string | null {
  try {
    return [
      workloadRuntimeCacheSignature(resolved),
      declaredModelSourceSignature?.() ?? "",
      [...servingWithdrawnWorkloads()].sort().join("\0"),
    ].join("\n");
  } catch {
    return null;
  }
}

export function declaredModelBinding(
  model: string,
  resolved: ResolvedEnv,
): DeclaredModelEntryV1 | undefined {
  if (declaredModelSource === null) return undefined;
  const key = declaredBindingCacheKey(resolved);
  if (key !== null && declaredBindingCache?.key === key)
    return declaredBindingCache.byId.get(model);
  const byId = new Map(declaredModelEntries().map((entry) => [entry.id, entry]));
  if (key !== null) declaredBindingCache = { key, byId };
  return byId.get(model);
}

function peerDenialEntry(model: string, ownerNodeId: string, known: boolean): DeclaredModelEntryV1 {
  return {
    id: model,
    workload: "peer-declaration-history",
    kind: "ModelRun",
    ownerNodeId,
    state: known ? "cold" : "unavailable",
    autoLoadEligible: false,
    reason: known ? "peer-owner-unverified" : "peer-owner-history-overflow",
  };
}

/** Historic peer evidence fences fallback only after selection finds no serving route. */
export function retainedPeerDeclaration(
  model: string,
  snapshots: ReadonlyMap<string, workloadRuntime.PeerSnapshot> = productionPeerSnapshots,
  nodeId: string = LOCAL_NODE_NAME,
): DeclaredModelEntryV1 | undefined {
  for (const [ownerNodeId, { declaredDenials }] of snapshots) {
    if (ownerNodeId === nodeId || ownerNodeId === LOCAL_NODE_NAME || declaredDenials === undefined)
      continue;
    const known = declaredDenials.aliases.has(model);
    if (known || declaredDenials.saturated) return peerDenialEntry(model, ownerNodeId, known);
  }
  return undefined;
}

function expiredLegacyPeerAlias(
  model: string,
  resolved: ResolvedEnv,
): DeclaredModelEntryV1 | undefined {
  const now = Date.now();
  for (const [ownerNodeId, snapshot] of proxyPeerSnapshots()) {
    if (
      ownerNodeId === LOCAL_NODE_NAME ||
      now - snapshot.fetchedAt <= workloadRuntime.PEER_ROUTE_STALE_MS
    ) {
      continue;
    }
    const advertised = snapshot.workloads.find((row) => row.modelId === model);
    if (advertised === undefined) continue;
    if (
      defaultTargetModelIds(resolved).has(model) &&
      (isExperimentalRoute(advertised) ||
        workloadRuntime.catalogQualificationStages(resolved).get(model) === "experimental")
    ) {
      continue;
    }
    return peerDenialEntry(model, ownerNodeId, true);
  }
  return undefined;
}

export function requiresManagedDefaultOwner(
  model: string,
  resolved: ResolvedEnv,
  binding: DeclaredModelEntryV1 | undefined,
): boolean {
  return (
    binding !== undefined &&
    defaultTargetModelIds(resolved).has(model) &&
    hasManagedRuntimeMarker(resolved.LOCAL_AI_RUNTIME_DIR)
  );
}

export function declaredRouteRejection(
  entry: DeclaredModelEntryV1 | undefined,
  hasOwnerRoute: boolean,
  bodyText: string | undefined,
): Response | null {
  if (entry === undefined) return null;
  if (entry.state === "cold" && hasOwnerRoute && !isDeclaredStaleReason(entry.reason)) return null;
  if (entry.state !== "ready" && entry.state !== "loading") {
    return declaredNotLoadedResponse(entry.id, entry, bodyText);
  }
  if (hasOwnerRoute) return null;
  return declaredNotLoadedResponse(
    entry.id,
    {
      ...entry,
      state: "cold",
      autoLoadEligible: false,
      reason: "stale-owner-epoch",
    },
    bodyText,
  );
}

/**
 * #280 DF-07: 503 for a pin whose only routes are live but fail serving
 * readiness (a warming ModelHost). The declared catalog state wins when it
 * carries a stronger state than the synthesized warming; a stale `ready`
 * declaration never unlocks a warming route. Otherwise a `loading` entry is
 * synthesized and validated through DeclaredModelEntryV1Schema. No
 * Retry-After.
 */
function servingNotReadyRejectionFor(
  model: string,
  entry: RouteEntry,
  bodyText: string | undefined,
): Response {
  const declared = declaredModelEntries().find((candidate) => candidate.id === model);
  if (declared !== undefined && declared.state !== "ready") {
    return declaredNotLoadedResponse(model, declared, bodyText);
  }
  const synthesized = DeclaredModelEntryV1Schema.parse({
    id: model,
    workload: entry.workload,
    kind: entry.kind,
    ownerNodeId: "local",
    state: "loading",
    autoLoadEligible: false,
    reason: "serving-readiness-pending",
  });
  return declaredNotLoadedResponse(model, synthesized, bodyText);
}

/**
 * #280 DF-07: true when a withdrawn local route is the engine at the default
 * endpoint. A llama-server workload launched without an endpoint override binds
 * LLAMA_CPP_HOST:LLAMA_CPP_PORT and records that host and port, so an exact
 * endpoint match identifies the default llama-server ModelRun under a stop.
 * Peer routes are never withdrawn and never match.
 */
function withdrawnAtDefaultEndpoint(
  entries: readonly RouteEntry[],
  resolved: ResolvedEnv,
): boolean {
  const defaultEndpoint = llamaEndpoint(resolved);
  return entries.some(
    (entry) =>
      entry.isPeer !== true && `http://${entry.host}:${String(entry.port)}` === defaultEndpoint,
  );
}

/**
 * #280 DF-07: 503 for a pin whose only routes are withdrawn (the workload is
 * being stopped). The declared catalog state wins when it carries a non-ready
 * state; otherwise a `draining` entry with reason `route-withdrawn` is
 * synthesized and validated through DeclaredModelEntryV1Schema. The result is a
 * `model_not_loaded` 503, state draining, no Retry-After.
 */
function servingWithdrawnRejectionFor(
  model: string,
  entry: RouteEntry,
  bodyText: string | undefined,
): Response {
  const declared = declaredModelEntries().find((candidate) => candidate.id === model);
  if (declared !== undefined && declared.state !== "ready") {
    return declaredNotLoadedResponse(model, declared, bodyText);
  }
  const synthesized = DeclaredModelEntryV1Schema.parse({
    id: model,
    workload: entry.workload,
    kind: entry.kind,
    ownerNodeId: "local",
    state: "draining",
    autoLoadEligible: false,
    reason: "route-withdrawn",
  });
  return declaredNotLoadedResponse(model, synthesized, bodyText);
}

/**
 * Route a JSON request by its body `model` field. Reads (and size-caps)
 * the body when it hasn't been read yet; leaves the default target in
 * place when the model is absent or empty.
 *
 * #306: when the body carries a non-empty `model` that matches no route
 * and the route map is non-empty, the request is answered with an explicit
 * `model_not_routed` 404 instead of silently falling through to the
 * default llama-server — unless the model is one of the default target's
 * own ids (LLAMA_CPP_SERVER_ALIAS / LLAMA_CPP_DEFAULT_MODEL), which keep
 * the fallthrough.
 *
 * #280 D-2: ahead of that 404, an exact pin (by rel or catalog id) of a
 * catalog row declared unavailable whose rel matches no route is answered
 * with a typed `model_unavailable` 503, independent of whether the route
 * map has any entries — so an unavailable pin never reaches the default
 * endpoint. Default-target ids are exempt by rel, and so is a catalog id
 * whose rel is a default-target id, keeping parity with the `unavailable`
 * list in listOpenAIModels.
 *
 * #280 DF-07: routing goes through servingRouteForModel, which gates a live
 * route on declared serving readiness. When every candidate for the id is
 * live but warming (and, per #518, an experimental candidate never falls back
 * ahead of a non-experimental one), the pin is answered with a warming-only
 * `model_not_loaded` 503 (or the declared catalog state when one exists) —
 * never a forward to a warming host. Default-target ids instead fall through
 * to the default endpoint for a warming id, mirroring routeMissResponse.
 *
 * #280 DF-07 (AC4b): a workload being stopped has its local routes withdrawn
 * for the stop's duration; when every candidate for the id is withdrawn, the
 * pin is answered with a `model_not_loaded` 503 in state draining (the declared
 * catalog state when one exists, else a synthesized `route-withdrawn` entry).
 * A default-target id is rejected the same way when any withdrawn candidate
 * serves at the default endpoint (LLAMA_CPP_HOST:LLAMA_CPP_PORT): that is the
 * default llama-server ModelRun being stopped, so the fallthrough would forward
 * to the dying engine. A default-target id whose withdrawn routes all live on
 * other endpoints still falls through to the default endpoint, a distinct
 * engine the stop does not touch, mirroring the warming path.
 *
 * Known limitation: when the operator's extraArgs already pass `--alias`
 * or `-a`, server.ts skips adding `--alias LLAMA_CPP_SERVER_ALIAS`, so the
 * default server's actual advertised id is not recognised as a
 * default-target id. Requests for it get `model_not_routed` while routes
 * exist; set LLAMA_CPP_SERVER_ALIAS or LLAMA_CPP_DEFAULT_MODEL to match.
 */
async function resolveJsonBodyRoute(context: ProxyContext): Promise<ProxyContext | Response> {
  if (context.bodyText === undefined) {
    const read = await readBoundedJsonBodyText(context.req);
    if (read.kind === "too-large") {
      return new Response("Payload Too Large", { status: 413 });
    }
    const bodyText = read.text;
    context = {
      ...context,
      bodyText,
      init: {
        ...context.init,
        body: bodyText,
      },
    };
  }
  const bodyText = context.bodyText;
  const model = bodyText ? requestedModelFromBody(bodyText) : undefined;
  if (model) {
    return await applyBodyModelRoute(context, model, bodyText);
  }
  return context;
}

async function selectBodyModelRoute(
  context: ProxyContext,
  model: string,
  bodyText: string | undefined,
  binding: DeclaredModelEntryV1 | undefined,
  managedDefaultOwner: boolean,
): Promise<ServingRouteOutcome | Response> {
  const exact =
    managedDefaultOwner || !defaultTargetModelIds(context.resolved).has(model)
      ? binding
      : undefined;
  const candidates = getRouteMap(context.resolved).candidates.get(model) ?? [];
  if (candidates.length === 0 && !managedDefaultOwner) return null;
  const owned =
    exact === undefined
      ? candidates
      : candidates.filter(
          ({ entry }) =>
            entry.isPeer !== true && entry.workload === exact.workload && entry.kind === exact.kind,
        );
  const rejection = declaredRouteRejection(exact, owned.length > 0, bodyText);
  if (rejection !== null) return rejection;
  const outcome = await servingRouteForModel(
    owned,
    context.pathname,
    context.search,
    context.preferredWorkload,
    context.sessionAffinity,
  );
  if (
    outcome !== null &&
    "routed" in outcome &&
    binding !== undefined &&
    isDeclaredStaleReason(binding.reason)
  ) {
    return declaredNotLoadedResponse(model, binding, bodyText);
  }
  return outcome;
}

async function applyBodyModelRoute(
  context: ProxyContext,
  model: string,
  bodyText: string | undefined,
): Promise<ProxyContext | Response> {
  const binding = declaredModelBinding(model, context.resolved);
  const managedDefaultOwner = requiresManagedDefaultOwner(model, context.resolved, binding);
  const outcome = await selectBodyModelRoute(
    context,
    model,
    bodyText,
    binding,
    managedDefaultOwner,
  );
  if (outcome instanceof Response) return outcome;
  if (outcome !== null && "routed" in outcome) {
    context.target = outcome.routed.target;
    context.route = outcome.routed;
    clearServingWarming(model);
    return context;
  }
  const peerDenial =
    retainedPeerDeclaration(model) ?? expiredLegacyPeerAlias(model, context.resolved);
  if (peerDenial !== undefined) return declaredNotLoadedResponse(model, peerDenial, bodyText);
  if (outcome === null) return routeMissResponse(context, model);
  // A withdrawn default ModelRun may itself be the engine behind the fallback.
  if (legacyDefaultFallback(context, model, outcome, managedDefaultOwner)) {
    clearServingWarming(model);
    return context;
  }
  if ("withdrawn" in outcome) {
    return servingWithdrawnRejectionFor(model, outcome.withdrawn, bodyText);
  }
  recordServingWarming(model);
  return servingNotReadyRejectionFor(model, outcome.warming, bodyText);
}

function legacyDefaultFallback(
  context: ProxyContext,
  model: string,
  outcome: Exclude<ServingRouteOutcome, null | { routed: unknown }>,
  managedDefaultOwner: boolean,
): boolean {
  return (
    !managedDefaultOwner &&
    defaultTargetModelIds(context.resolved).has(model) &&
    (!("withdrawn" in outcome) ||
      !withdrawnAtDefaultEndpoint(outcome.withdrawnEntries, context.resolved))
  );
}

function localCountedChatRequest(context: ProxyContext): boolean {
  const { pathname, req } = context;
  return (
    pathname === "/v1/chat/completions" &&
    req.method === "POST" &&
    context.search === "" &&
    context.isAnthropic !== true &&
    context.isResponsesApi !== true &&
    !req.headers.has(SESSION_HEADER) &&
    !requestBodyContainsOmlxRequestHandle(context.bodyText)
  );
}

function coldOwnerRoute(
  context: ProxyContext,
  declaration: DeclaredModelEntryV1,
): (ProxyContext & { coldRoute: NonNullable<ProxyContext["coldRoute"]> }) | Response {
  const { pathname, req } = context;
  const eligible =
    declaration.state === "loading" ||
    (declaration.state === "cold" && declaration.autoLoadEligible);
  if (
    !eligible ||
    isDeclaredStaleReason(declaration.reason) ||
    req.method !== "POST" ||
    context.search !== "" ||
    context.isAnthropic === true ||
    context.isResponsesApi === true ||
    req.headers.has(SESSION_HEADER) ||
    requestBodyContainsOmlxRequestHandle(context.bodyText) ||
    (pathname !== "/v1/chat/completions" && pathname !== "/v1/completions")
  ) {
    return declaredNotLoadedResponse(declaration.id, declaration, context.bodyText);
  }
  return { ...context, coldRoute: { path: pathname, declaration } };
}

/** Rejection chain for a body model that matched no route (#306 + #280). */
function routeMissResponse(context: ProxyContext, model: string): ProxyContext | Response {
  const unavailableRejection = declaredUnavailableRejectionFor(model, context.resolved);
  if (unavailableRejection) return unavailableRejection;
  if (context.trustedColdOwner !== undefined) {
    const declaration = declaredModelEntries().find((entry) => entry.id === model);
    if (declaration !== undefined) return coldOwnerRoute(context, declaration);
  }
  const notLoadedRejection = declaredNotLoadedRejectionFor(
    model,
    context.resolved,
    context.bodyText,
  );
  if (notLoadedRejection) return notLoadedRejection;
  const routeMap = getRouteMap(context.resolved).winner;
  if (
    hasManagedRuntimeMarker(context.resolved.LOCAL_AI_RUNTIME_DIR) ||
    (routeMap.size > 0 && !defaultTargetModelIds(context.resolved).has(model))
  ) {
    return modelNotRoutedResponse(model, [...routeMap.keys()].sort());
  }
  return context;
}

async function resolveRoute(context: ProxyContext): Promise<ProxyContext | Response> {
  const { req } = context;
  if (req.method === "GET" || req.method === "HEAD") return context;

  const contentType = req.headers.get("content-type");
  if (isJsonContentType(contentType)) {
    return await resolveJsonBodyRoute(context);
  }

  context.init = {
    ...context.init,
    body: req.body,
  };
  (context.init as unknown as { duplex: string }).duplex = "half";
  return context;
}

function requestBodyContainsOmlxRequestHandle(bodyText: string | undefined): boolean {
  if (!bodyText) return false;
  try {
    const parsed = JSON.parse(bodyText) as { x_omlx_request_handle?: unknown };
    return Object.prototype.hasOwnProperty.call(parsed, "x_omlx_request_handle");
  } catch {
    return false;
  }
}

function composeAbortSignals(
  ...candidates: (AbortSignal | null | undefined)[]
): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  for (const candidate of candidates) {
    if (candidate) signals.push(candidate);
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") return anyFn.call(AbortSignal, signals);
  const controller = new AbortController();
  const propagate = (source: AbortSignal): void => {
    if (source.aborted) controller.abort(source.reason);
    else
      source.addEventListener(
        "abort",
        () => {
          controller.abort(source.reason);
        },
        { once: true },
      );
  };
  for (const s of signals) propagate(s);
  return controller.signal;
}

// Statuses whose Response must have a null body; never wrap them.
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * #316: return `upstream` with a body that aborts `upstreamAbort` when the
 * client cancels it, so the upstream fetch is torn down explicitly instead of
 * relying on body-cancel propagation alone. Chunks, close and errors pass
 * through unchanged; normal completion never aborts.
 */
function abortUpstreamOnBodyCancel(upstream: Response, upstreamAbort: AbortController): Response {
  if (upstream.body === null || NULL_BODY_STATUSES.has(upstream.status)) return upstream;
  const reader = upstream.body.getReader();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (cancelled) return;
        throw error;
      }
      if (cancelled) return;
      if (chunk.done) {
        controller.close();
        return;
      }
      controller.enqueue(chunk.value);
    },
    async cancel(reason: unknown): Promise<void> {
      cancelled = true;
      upstreamAbort.abort();
      try {
        await reader.cancel(reason);
      } catch {
        // The abort above may already have errored the upstream body.
      }
    },
  });
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}

const DEFAULT_UPSTREAM_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Whole-request budget for the proxied upstream fetch, applied as an
 * AbortSignal composed into `init.signal` in forward(). Bun's HTTP
 * client hardcodes its own ~5-minute socket idle ceiling
 * (socket.setTimeoutMinutes(5) in src/http.zig) that cuts cold
 * long-context prefills which legitimately run longer, so the proxy
 * also passes `timeout: false` to lift that implicit ceiling and lets
 * this signal be the only bound. Override with
 * LLAMACTL_UPSTREAM_TIMEOUT_MS (milliseconds; non-positive or
 * unparseable values fall back to the 15-minute default).
 */
export function upstreamTimeoutMs(): number {
  const raw = process.env["LLAMACTL_UPSTREAM_TIMEOUT_MS"];
  if (!raw) return DEFAULT_UPSTREAM_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_UPSTREAM_TIMEOUT_MS;
  return parsed;
}

function requestBodyForAdmission(body: RequestInit["body"]): string | null {
  if (typeof body === "string") return body;
  return body === null || body === undefined ? "" : null;
}

function routeStillOwned(route: RoutedEntry, resolved: ResolvedEnv): boolean {
  if (servingWithdrawnWorkloads().has(route.workload)) return false;
  return workloadRuntime
    .listWorkloadRoutes(resolved, route.workload)
    .some(
      (current) =>
        current.pid === route.pid &&
        current.engine === route.engine &&
        current.kind === route.kind &&
        current.host === route.host &&
        current.port === route.port &&
        current.model === route.model,
    );
}

export function bindLocalEngineWorkload(
  target: string,
  resolved: ResolvedEnv,
): Pick<LocalEngineRequest, "workload" | "stillOwnsTarget" | "pretokenizedCompletion"> {
  const identity = workloadRuntime.identifyLocalEngineAtTarget(target, resolved);
  if (identity === undefined) return { stillOwnsTarget: () => false };
  return {
    workload: identity.workload,
    ...(identity.engine === "llamacpp" ? { pretokenizedCompletion: true } : {}),
    stillOwnsTarget: (): boolean => {
      if (isRouteWithdrawn(identity.workload)) return false;
      const current = workloadRuntime.identifyLocalEngineAtTarget(target, resolved);
      return (
        current?.workload === identity.workload &&
        current.kind === identity.kind &&
        current.engine === identity.engine &&
        current.pid === identity.pid &&
        current.startedAt === identity.startedAt
      );
    },
  };
}

function bindManagedDefaultEngine(
  context: ProxyContext,
): Pick<LocalEngineRequest, "workload" | "stillOwnsTarget" | "pretokenizedCompletion"> {
  const model = requestedModelFromBody(context.bodyText ?? "");
  const hasDeclaration = (): boolean => declaredModelEntries().some((entry) => entry.id === model);
  if (model !== undefined && hasDeclaration()) {
    // A declaration names an owner. It cannot authorize the implicit
    // default engine when routing did not find a verified serving target.
    return { stillOwnsTarget: () => false };
  }
  const binding = bindLocalEngineWorkload(context.target, context.resolved);
  if (model === undefined) return binding;
  return {
    ...binding,
    stillOwnsTarget: () => !hasDeclaration() && binding.stillOwnsTarget?.() === true,
  };
}

function forwardColdOwner(
  context: ProxyContext,
  route: NonNullable<ProxyContext["coldRoute"]>,
  owner: ColdEngineForwarder,
  options?: Partial<Pick<ColdEngineDispatch, "deadlineMs" | "stillOwnsTarget">>,
): Promise<Response> {
  const init = context.init;
  return owner({
    ...route,
    body: requestBodyForAdmission(init.body),
    clientSignal: context.req.signal,
    deadlineMs: Math.min(options?.deadlineMs ?? Infinity, Date.now() + upstreamTimeoutMs()),
    ...omitUndefined({ stillOwnsTarget: options?.stillOwnsTarget }),
    principal: { bearer: context.req.headers.get("authorization") },
    pinned: context.req.headers.has(SESSION_HEADER),
    send: (target, signal, body, transport = fetch) => {
      const upstream: RequestInit & { timeout: boolean } = {
        ...withLocalEngineBody(init, body),
        signal,
        redirect: "error",
        timeout: false,
      };
      return transport(target, upstream);
    },
  });
}

function forwardAdmittedEngine(
  context: ProxyContext,
  init: RequestInit,
): Promise<Response> | undefined {
  if (context.req.method !== "POST" || context.route?.isPeer === true) return undefined;
  const admit = getLocalEngineForwarder();
  if (admit === undefined) return undefined;
  const { signal } = context.init;
  const route = context.route;
  const forward = context.acceptedLocalDemand === admit ? (admit.forwardAccepted ?? admit) : admit;
  return forward({
    target: context.target,
    clientSignal: context.req.signal,
    deadlineMs: Date.now() + upstreamTimeoutMs(),
    body: requestBodyForAdmission(init.body),
    principal: { bearer: context.req.headers.get("authorization") },
    pinned: context.req.headers.has(SESSION_HEADER),
    ...(route === undefined
      ? bindManagedDefaultEngine(context)
      : {
          workload: route.workload,
          ...(route.engine === "llamacpp" ? { pretokenizedCompletion: true as const } : {}),
          stillOwnsTarget: () => routeStillOwned(route, context.resolved),
        }),
    ...(signal === null || signal === undefined ? {} : { engineSignal: signal }),
    send: (engineSignal, body, transport = fetch) =>
      transport(context.target, {
        ...withLocalEngineBody(init, body),
        signal: engineSignal,
        redirect: "error",
      }),
  });
}

async function forward(context: ProxyContext): Promise<Response> {
  if (context.route?.isPeer && requestBodyContainsOmlxRequestHandle(context.bodyText)) {
    return Response.json({ error: "cross-node slot ops not supported" }, { status: 400 });
  }

  const init: RequestInit & {
    headers: Headers;
    tls?: { ca: string; serverName?: string };
    timeout?: boolean;
  } = {
    ...context.init,
    headers: new Headers(context.init.headers ?? {}),
    // Bun's HTTP client arms every fetch socket with a ~5-minute idle
    // ceiling (socket.setTimeoutMinutes(5) in src/http.zig), and no
    // positive RequestInit timeout value adjusts it — `timeout: false`
    // is the only lever that lifts it. Without this, a slow upstream
    // dies mid-request with "The operation timed out" before the
    // explicit AbortSignal below ever gets to run.
    timeout: false,
  };
  if (context.route?.isPeer && context.route.token) {
    init.headers.set("authorization", `Bearer ${context.route.token}`);
  }
  const peerTls = peerTlsForRoute(context.route);
  if (peerTls) (init as RequestInit & { tls?: { ca: string; serverName?: string } }).tls = peerTls;
  const admitted = forwardAdmittedEngine(context, init);
  if (admitted !== undefined) return await admitted;
  // Propagate the client's AbortSignal to the upstream fetch so that a client
  // disconnect promptly cancels upstream inference and releases warm-hit lease
  // + registry reservation via the finally in proxyOpenAI. Compose with any
  // pre-existing signal already staged on init (e.g. a timeout) rather than
  // stomping on it, and with the configured upstream budget. The per-request
  // controller is aborted when the client cancels the response body (#316).
  const upstreamAbort = new AbortController();
  init.signal =
    composeAbortSignals(
      context.req.signal,
      context.init.signal,
      upstreamAbort.signal,
      AbortSignal.timeout(upstreamTimeoutMs()),
    ) ?? null;

  let upstream: Response;
  try {
    upstream = await fetch(context.target, init);
  } catch (err) {
    return Response.json(
      {
        error: {
          message: `upstream llama-server unreachable: ${(err as Error).message}`,
          type: "llamactl_upstream_error",
        },
      },
      { status: 502 },
    );
  }
  // Skip route-cache invalidation when the 502 is attributable to a client
  // abort: a disconnected caller says nothing about peer reachability, and
  // wrongly evicting the cache would force a full route-map rebuild on the
  // next request just because one client hung up.
  if (context.route?.isPeer && upstream.status === 502 && !context.req.signal.aborted) {
    invalidateRouteCacheEntry(context.route.model);
  }
  return abortUpstreamOnBodyCancel(upstream, upstreamAbort);
}

function checkFalseHit(kv: KvRequestState, firstResponseToken: string | null): boolean {
  if (
    !kv.warmHitSha ||
    !kv.enforceFirstTokenEquivalence ||
    kv.warmHitExpectedFirstResponseToken === null ||
    firstResponseToken === null ||
    kv.warmHitExpectedFirstResponseToken === firstResponseToken
  ) {
    return false;
  }
  kv.runtime.storage.kv_false_hit_total += 1;
  console.warn(
    JSON.stringify({
      event: "kv_false_hit",
      workload: kv.workload,
      sha: kv.warmHitSha,
      expected: kv.warmHitExpectedFirstResponseToken,
      got: firstResponseToken,
    }),
  );
  const staleSha = kv.warmHitSha;
  kv.runtime.storage.safeWrite(() => {
    kv.runtime.registry.release(staleSha);
    kv.runtime.registry.tryDelete(staleSha, kv.warmHitUpstreamSlotFile ?? undefined);
  });
  kv.warmHitLease?.release();
  kv.warmHitSha = null;
  kv.warmHitUpstreamSlotFile = null;
  kv.warmHitLease = null;
  return true;
}

/**
 * Write the slot trailer + registry row for a freshly saved slot.
 * Returns the insert timestamp, or null when the registry write
 * failed (callers skip eviction/sweep in that case).
 */
function commitSlotToRegistry(
  context: ProxyContext,
  kv: KvRequestState,
  slotFile: string,
  firstResponseToken: string | null,
  upstreamJson: unknown,
): { now: number } | null {
  const now = Date.now();
  const trailer: KvTrailer = { extFlags: 0 };
  let extFlags = 0;
  const toolMap = extractToolMapFromJson(upstreamJson);
  if (Object.keys(toolMap).length > 0) {
    extFlags |= EXT_FLAG_TOOL_MAP;
    trailer.toolMap = toolMap;
  }
  const sessionTitle = deriveSessionTitle(context.anthropicRequest);
  if (sessionTitle) {
    extFlags |= EXT_FLAG_SESSION_TITLE;
    trailer.sessionTitle = sessionTitle;
  }
  if (extFlags !== 0) {
    trailer.extFlags = extFlags;
    const wroteTrailer = writeTrailer(slotFile, trailer, kv.runtime.storage);
    if (!wroteTrailer.ok) {
      extFlags = 0;
      console.warn(
        `[kvstore] trailer save skipped for workload='${kv.workload}' sha='${kv.sha}': ${wroteTrailer.reason}`,
      );
    }
  }
  const wrote = kv.runtime.storage.safeWrite(() => {
    kv.runtime.registry.insert({
      sha: kv.sha,
      workload: kv.workload,
      model: kv.model ?? null,
      upstreamSlotFile: slotFile,
      quantBits: kv.quantBits,
      tokens: kv.prefixMetric,
      ctxSize: kv.ctxSize,
      hits: 0,
      createdAt: now,
      lastUsed: now,
      payloadBytes: ((): number => {
        try {
          return statSync(slotFile).size;
        } catch {
          return kv.prefixMetric;
        }
      })(),
      textBytes: kv.prefixMetric,
      reason: "cold",
      prefixByteLength: kv.prefixMetric,
      workloadEpoch: kv.workloadEpoch,
      quarantined: 0,
      state: "idle",
      firstResponseToken,
      extFlags,
    });
  });
  if (!wrote.ok) return null;
  return { now };
}

/**
 * Serialize the upstream KV slot to disk for the given lease slot.
 * Returns the absolute slot file path, or null when the upstream
 * save was skipped or failed.
 */
async function saveSlotUpstream(
  context: ProxyContext,
  kv: KvRequestState,
  slotId: number,
): Promise<string | null> {
  const slotDir = kv.slotDir;
  mkdirSync(slotDir, { recursive: true });
  const slotBasename = `${kv.sha}.kvslot`;
  const slotFile = join(slotDir, slotBasename);
  const slotClient = slotClientFor(
    kv.runtime,
    kv.workload,
    kv.host,
    kv.port,
    context.route?.engine,
  );
  // llama-server's slot API only accepts a bare filename (relative to its
  // --slot-save-path). We store the absolute path in the registry for
  // orphan sweep + integrity scan, but pass basename to the upstream call.
  // oMLX additionally requires `model` in the payload (HTTP 400 otherwise).
  const saved = await slotClient.save(
    slotId,
    slotBasename,
    context.route?.engine === "omlx" ? { model: context.route.model } : undefined,
  );
  if (!saved.ok) {
    console.warn(
      `[kvstore] slot save skipped for workload='${kv.workload}' sha='${kv.sha}': ${saved.reason}`,
    );
    return null;
  }
  return slotFile;
}

async function parseUpstreamJsonBody(upstream: Response, shouldParse: boolean): Promise<unknown> {
  if (!shouldParse) return null;
  try {
    return await upstream.clone().json();
  } catch {
    return null;
  }
}

/**
 * oMLX save requires the save-by-handle path; if this server can't do it,
 * skip before acquiring a lease (avoids the slot_serialize_failed noise that
 * 4e101c7 removed, and a leaked lease). Gate the probe to the omlx engine.
 */
async function saveHandleSupportedForRoute(
  context: ProxyContext,
  kv: KvRequestState,
): Promise<boolean> {
  if (context.route?.engine !== "omlx") return true;
  const saveProbeClient = slotClientFor(
    kv.runtime,
    kv.workload,
    kv.host,
    kv.port,
    context.route.engine,
  );
  return await saveProbeClient.supportsSaveHandle();
}

function purgeStaleEpochEntries(kv: KvRequestState): void {
  try {
    kv.runtime.registry.deleteEpochStale(kv.workload, kv.workloadEpoch);
  } catch (error) {
    console.warn(
      `[kvstore] stale epoch purge failed for workload='${kv.workload}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function sweepOrphanSlots(kv: KvRequestState, now: number): void {
  try {
    sweepOrphanSlotFiles({
      slotDir: kv.slotDir,
      registry: kv.runtime.registry,
      ttlMs: 24 * 60 * 60 * 1000,
      now,
    });
  } catch (error) {
    console.warn(
      `[kvstore] orphan sweep failed for workload='${kv.workload}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Save the slot upstream, commit it to the registry, then run eviction + maintenance. */
async function persistSlotAndMaintain(
  context: ProxyContext,
  kv: KvRequestState,
  slotId: number,
  firstResponseToken: string | null,
  upstreamJson: unknown,
): Promise<void> {
  const slotFile = await saveSlotUpstream(context, kv, slotId);
  if (slotFile === null) return;
  const committed = commitSlotToRegistry(context, kv, slotFile, firstResponseToken, upstreamJson);
  if (committed === null) return;
  const { now } = committed;

  const eviction = runEvictionIfOverBudget(
    kv.runtime.registry,
    kv.workload,
    kvWorkloadBudgetBytes(),
    now,
  );
  for (const blockedSha of eviction.blockedActive) {
    logSlotInjectionEvent("slot_eviction_blocked_active_request", {
      workload: kv.workload,
      sha: blockedSha,
    });
  }
  purgeStaleEpochEntries(kv);
  sweepOrphanSlots(kv, now);
}

async function maybePersistKv(context: ProxyContext, upstream: Response): Promise<void> {
  const kv = context.kv;
  if (!kv) return;
  const contentType = upstream.headers.get("content-type");
  const shouldParseJson = upstream.status === 200 && isJsonContentType(contentType);
  const upstreamJson: unknown = await parseUpstreamJsonBody(upstream, shouldParseJson);
  const firstResponseToken = upstreamJson
    ? extractFirstResponseTokenFromJson(upstreamJson)
    : await readFirstResponseToken(upstream);
  try {
    checkFalseHit(kv, firstResponseToken);

    if (!kv.shouldPersist) return;
    // Deferred (phase9): defer KV save for streams until exact replay boundaries are captured.
    if (contentType?.toLowerCase().startsWith("text/event-stream")) return;
    if (upstream.status !== 200 || !isJsonContentType(contentType) || upstreamJson === null) return;
    if (!(await saveHandleSupportedForRoute(context, kv))) return;

    const allocator = slotAllocatorFor(kv.runtime, kv.workload);
    const lease = allocator.acquire();
    if (!lease) return;
    try {
      await persistSlotAndMaintain(context, kv, lease.slotId, firstResponseToken, upstreamJson);
    } finally {
      lease.release();
    }
  } finally {
    releaseWarmHitLease(context);
  }
}

/** Copy upstream headers, dropping the hop-by-hop ones the proxy must not forward. */
function sanitizedResponseHeaders(upstream: Response): Headers {
  const respHeaders = new Headers();
  for (const [key, value] of upstream.headers.entries()) {
    const lower = key.toLowerCase();
    if (lower === "transfer-encoding" || lower === "connection") continue;
    respHeaders.set(key, value);
  }
  return respHeaders;
}

function translateAnthropicSseResponse(context: ProxyContext, upstream: Response): Response {
  if (!upstream.body) return upstream;
  const respHeaders = sanitizedResponseHeaders(upstream);
  respHeaders.set("content-type", "text/event-stream");
  const translated = translateOpenAIStreamToAnthropic(upstream.body, {
    model: context.anthropicModel ?? "claude-compatible",
  });
  const response = new Response(translated, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });
  anthropicStreamCompletionByResponse.set(
    response,
    (translated as ReadableStream<Uint8Array> & { completed?: Promise<boolean> }).completed ??
      Promise.resolve(true),
  );
  return response;
}

async function translateAnthropicJsonResponse(upstream: Response): Promise<Response> {
  try {
    // #367: read the reply once; no unread clone copy is kept.
    const translated = translateOpenAIResponse((await upstream.json()) as never);
    const respHeaders = sanitizedResponseHeaders(upstream);
    return Response.json(translated, { status: upstream.status, headers: respHeaders });
  } catch (error) {
    return Response.json(
      {
        error: {
          message: error instanceof Error ? error.message : "anthropic response translation failed",
          type: "anthropic_response_translation_error",
        },
      },
      { status: 502 },
    );
  }
}

async function translateResponsesJsonResponse(upstream: Response): Promise<Response> {
  try {
    // #367: read the reply once; no unread clone copy is kept.
    const translated = translateChatCompletionToResponses((await upstream.json()) as never);
    const respHeaders = sanitizedResponseHeaders(upstream);
    return Response.json(translated, { status: upstream.status, headers: respHeaders });
  } catch (error) {
    return Response.json(
      {
        error: {
          message: error instanceof Error ? error.message : "responses response translation failed",
          type: "responses_response_translation_error",
        },
      },
      { status: 502 },
    );
  }
}

/**
 * Named seam for Responses API SSE streaming translation.
 *
 * Contract: streaming over /v1/responses is not implemented. Rather than
 * silently passing chat-completions-shaped SSE frames to a client that
 * believes it is talking to the Responses API (silently wrong-shaped data),
 * fail closed with an explicit 501 error in the responses_translation_error
 * shape used by the rest of the Responses translation surface.
 *
 * This is the extension point for full streaming support. The non-streaming
 * JSON path (translateResponsesJsonResponse) is fully wired; this SSE path
 * refuses until a streaming translator is implemented.
 *
 * The caller cancels the started upstream stream before returning this 501 so
 * the engine does not keep decoding to max_tokens after the refusal (#316).
 */
function translateResponsesSseResponse(): Response {
  return responsesTranslationErrorResponse(
    new ResponsesTranslationError("streaming is not supported for /v1/responses", 501),
  );
}

async function discardUpstreamBody(upstream: Response): Promise<void> {
  if (upstream.body === null || upstream.bodyUsed) return;
  try {
    await upstream.body.cancel();
  } catch {
    /* already errored/closed */
  }
}

async function maybeTranslateResponse(
  context: ProxyContext,
  upstream: Response,
): Promise<Response> {
  const contentType = upstream.headers.get("content-type");
  if (context.isAnthropic && contentType?.toLowerCase().startsWith("text/event-stream")) {
    return translateAnthropicSseResponse(context, upstream);
  }
  if (context.isAnthropic && upstream.ok && contentType && isJsonContentType(contentType)) {
    return await translateAnthropicJsonResponse(upstream);
  }
  if (context.isResponsesApi && contentType?.toLowerCase().startsWith("text/event-stream")) {
    // Cancel the started upstream stream so the engine stops decoding (#316).
    await discardUpstreamBody(upstream);
    return translateResponsesSseResponse();
  }
  if (context.isResponsesApi && upstream.ok && contentType && isJsonContentType(contentType)) {
    return await translateResponsesJsonResponse(upstream);
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: sanitizedResponseHeaders(upstream),
  });
}

/**
 * Resolve the model string for vendor-field stripping from the ALREADY-parsed
 * body, avoiding a second JSON.parse of the same text. Mirrors the prior chain
 * `requestedModelFromBody(bodyText) ?? route?.model ?? "unknown"` exactly:
 * requestedModelFromBody returned `parsed.model` only when it was a string, so
 * a non-string `model` falls through to the route model and then "unknown".
 */
function resolveStripVendorModel(
  parsedBody: Record<string, unknown>,
  routeModel: string | undefined,
): string {
  const bodyModel = parsedBody["model"];
  return (typeof bodyModel === "string" ? bodyModel : undefined) ?? routeModel ?? "unknown";
}

export function __resolveStripVendorModelForTests(
  parsedBody: Record<string, unknown>,
  routeModel: string | undefined,
): string {
  return resolveStripVendorModel(parsedBody, routeModel);
}

/** Strip user-supplied oMLX vendor fields from a JSON body in place on the context. */
function stripVendorFieldsFromBody(routed: ProxyContext): void {
  if (!routed.bodyText) return;
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(routed.bodyText);
  } catch {
    parsedBody = null;
  }
  if (!isRecord(parsedBody)) return;
  stripUserSuppliedOmlxVendorFields(
    parsedBody,
    resolveStripVendorModel(parsedBody, routed.route?.model),
    routed.route?.workload ?? "unknown",
  );
  const strippedBodyText = JSON.stringify(parsedBody);
  if (strippedBodyText !== routed.bodyText) {
    routed.bodyText = strippedBodyText;
    routed.init = {
      ...routed.init,
      body: strippedBodyText,
    };
  }
}

/**
 * osmos-api decodes greedy-only and answers 400 on non-greedy sampling
 * fields, so libosmos routes get temperature/top_p/n rewritten and `stop`
 * dropped before the body feeds the response-cache key and the upstream
 * fetch. Runs after stripVendorFieldsFromBody so both rewrites land on the
 * same parsed record; already-greedy bodies and every other engine stay
 * byte-identical. An integer max_completion_tokens or max_tokens above
 * LIBOSMOS_MAX_TOKEN_CAP is clamped to it, since osmos-api only accepts a
 * cap of at most nine digits. An Anthropic Messages request with
 * `thinking.type` "disabled" gets `thinking: {type: "disabled"}` added to the
 * translated body, because osmos-api reads it natively and the translator
 * drops it.
 */
function sanitizeLibosmosGreedyFromBody(routed: ProxyContext): void {
  if (routed.route?.engine !== "libosmos") return;
  if (!routed.bodyText) return;
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(routed.bodyText);
  } catch {
    return;
  }
  if (!isRecord(parsedBody)) return;
  // Hoisted so the carry call stays on one line: the doc pin T4 matches the
  // `carryLibosmosAnthropicThinkingDisabled(parsedBody,` substring.
  const routedAnthropic: unknown =
    routed.isAnthropic === true ? routed.anthropicRequest : undefined;
  const fields = [
    ...sanitizeLibosmosGreedyBody(parsedBody),
    ...clampLibosmosTokenCaps(parsedBody),
    ...carryLibosmosAnthropicThinkingDisabled(parsedBody, routedAnthropic),
  ];
  if (fields.length === 0) return;
  const bodyText = JSON.stringify(parsedBody);
  routed.bodyText = bodyText;
  routed.init = { ...routed.init, body: bodyText };
  console.warn(
    JSON.stringify({
      event: "libosmos_greedy_rewrite",
      workload: routed.route.workload,
      fields,
    }),
  );
}

/**
 * #557: the ingress protocol a request arrived on, mirroring the unified
 * path's classification (translation happens later, so the native body and
 * the protocol stay the client's own).
 */
function proxyIngressProtocol(context: ProxyContext): IngressProtocol {
  if (context.isAnthropic === true) return "anthropic-messages";
  if (context.isResponsesApi === true) return "openai-responses";
  return "openai-chat";
}

/**
 * #557: the inference operation the request asked for, read off the client's
 * original pathname (the anthropic/responses contexts rewrite `pathname` to
 * /v1/chat/completions, so it cannot be used here).
 */
function proxyInferenceOperation(reqUrl: string): InferenceOperation {
  const pathname = new URL(reqUrl).pathname;
  if (pathname.includes("/embeddings")) return "embed";
  if (pathname.endsWith("/tokenize")) return "count-tokens";
  return "generate";
}

function parseJsonRecordOrNull(bodyText: string | undefined): unknown {
  if (bodyText === undefined) return null;
  try {
    return JSON.parse(bodyText) as unknown;
  } catch {
    return null;
  }
}

/** The client's untranslated body, the only shape the feature derivation reads. */
function nativeRequestBody(context: ProxyContext): Record<string, unknown> {
  const native: unknown =
    context.isAnthropic === true
      ? context.anthropicRequest
      : context.isResponsesApi === true
        ? context.responsesRequest
        : parseJsonRecordOrNull(context.bodyText);
  return isRecord(native) ? native : {};
}

const LIBOSMOS_CHAT_PATH = "/v1/chat/completions";

/**
 * #557: osmos-api decodes `tool_choice: auto` only (tools/api/request.c:77
 * 'tool_choice: auto only'), so a body that carries any other `tool_choice`
 * yields a refusal message. Reads the translated chat body that is about to be
 * forwarded, which is also what the greedy rewrite rewrites; an absent or null
 * `tool_choice` yields undefined.
 */
function nonAutoToolChoiceMessage(
  workload: string,
  bodyText: string | undefined,
): string | undefined {
  const body: unknown = parseJsonRecordOrNull(bodyText);
  if (!isRecord(body) || !Object.prototype.hasOwnProperty.call(body, "tool_choice")) {
    return undefined;
  }
  const value = body["tool_choice"];
  if (value === null || value === "auto") return undefined;
  return `libosmos route ${workload} does not support tool_choice ${JSON.stringify(value)}: osmos-api accepts only tool_choice auto`;
}

/**
 * #557: osmos-api 934b51b9 tools/api/request.c request_tools reads only
 * `tools`, and request_read reads only `tool_choice`. So the deprecated OpenAI
 * `functions` list and `function_call` are silently ignored: the model runs with
 * no tools and a forced call is not forced. Yields a refusal message when the
 * body carries a non-empty `functions` or a non-inert `function_call`.
 */
function legacyFunctionsMessage(
  workload: string,
  bodyText: string | undefined,
): string | undefined {
  const body: unknown = parseJsonRecordOrNull(bodyText);
  if (!isRecord(body)) return undefined;
  const functions = Object.prototype.hasOwnProperty.call(body, "functions")
    ? body["functions"]
    : undefined;
  const hasFunctions = Array.isArray(functions) && functions.length > 0;
  const functionCall = Object.prototype.hasOwnProperty.call(body, "function_call")
    ? body["function_call"]
    : undefined;
  const hasForcedCall =
    functionCall !== undefined &&
    functionCall !== null &&
    functionCall !== "none" &&
    functionCall !== "auto";
  if (!hasFunctions && !hasForcedCall) return undefined;
  return `libosmos route ${workload} does not support the deprecated functions/function_call fields: osmos-api reads only tools (with tool_choice auto) and would silently drop them`;
}

function libosmosInvalidRequest(context: ProxyContext, code: string, message: string): Response {
  return Response.json(
    context.isAnthropic === true
      ? { type: "error", error: { type: "invalid_request_error", message } }
      : { error: { type: "invalid_request_error", code, message } },
    { status: 400 },
  );
}

/**
 * #557: the legacy (non-unified) path enforces the same
 * LIBOSMOS_PROXY_CAPABILITIES surface the unified gate filters on, because a
 * residency-exclusive libosmos arm has no other arm to fall through to: an
 * unsupported request would reach osmos-api, which would silently ignore
 * structured-output constraints (osmos-api never reads response_format, grammar
 * or json_schema) instead of reporting what the route cannot do. The refusal
 * also rejects any forwarded endpoint other than /v1/chat/completions, the only
 * POST endpoint osmos-api serves. Because the unified executor
 * (legacy-local-executor) delegates local arms to proxyOpenAI, the endpoint
 * refusal also applies to an admitted libosmos arm on the unified path; route
 * capabilities do not model endpoints, so it is a refusal rather than a
 * fall-through. It also refuses a non-auto `tool_choice`, which osmos-api would
 * answer with a 400. It additionally refuses the deprecated `functions` /
 * forced `function_call` fields, which osmos-api would silently drop.
 */
function libosmosCapabilityRefusal(context: ProxyContext): Response | undefined {
  const { route } = context;
  if (route?.engine !== "libosmos") return undefined;
  const nativeBody = nativeRequestBody(context);
  const rejection = checkRouteCapabilities(
    deriveRequestFeatures({
      operation: proxyInferenceOperation(context.req.url),
      ingressProtocol: proxyIngressProtocol(context),
      stream: nativeBody["stream"] === true,
      hasSession: false,
      nativeBody,
    }),
    proxyCapabilitiesForEngine("libosmos"),
  );
  if (rejection === null) {
    if (context.pathname !== LIBOSMOS_CHAT_PATH) {
      const message = `libosmos route ${route.workload} does not serve ${context.pathname}: osmos-api serves only POST /v1/chat/completions`;
      return libosmosInvalidRequest(context, "unsupported-endpoint", message);
    }
    const toolChoice = nonAutoToolChoiceMessage(route.workload, context.bodyText);
    if (toolChoice !== undefined) {
      return libosmosInvalidRequest(context, "unsupported-tool-choice", toolChoice);
    }
    const legacyFunctions = legacyFunctionsMessage(route.workload, context.bodyText);
    if (legacyFunctions !== undefined) {
      return libosmosInvalidRequest(context, "unsupported-functions", legacyFunctions);
    }
    return undefined;
  }
  const message = `libosmos route ${route.workload} does not support the request: ${rejection.reason}`;
  return Response.json(
    context.isAnthropic === true
      ? { type: "error", error: { type: "invalid_request_error", message } }
      : { error: { type: "invalid_request_error", code: rejection.reason, message } },
    { status: 400 },
  );
}

function warnKvStageFailure(stage: "lookup" | "persist", error: unknown): void {
  console.warn(
    `[openaiProxy] kv ${stage} failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function warnResponseCacheStageFailure(stage: "lookup" | "persist", error: unknown): void {
  console.warn(
    `[openaiProxy] response-cache ${stage} failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/**
 * #278 (DF-05): opt-in residency-lease admission for a locally routed
 * request. The registry is passed in by the caller (proxyOpenAI reads it once
 * per request, before route resolution) so a mid-request registry swap cannot
 * split the lease seam across two registries. `null` means "not applicable" (no
 * installed registry, no route, or a peer route) and the request proceeds
 * lease-free; a `Response` is the 503 refusal for a draining or unloaded
 * workload.
 */
function acquireProxyResidencyLease(
  registry: ResidencyLeases | null,
  route: RoutedEntry | undefined,
): Lease | Response | null {
  if (registry === null || route === undefined || route.isPeer === true) return null;
  const acquired = registry.acquire(route.workload);
  if (acquired.ok) return acquired.lease;
  const draining = acquired.reason === "Draining";
  return Response.json(
    {
      error: {
        message: `model ${route.model} (workload ${route.workload}) is ${draining ? "draining" : "not loaded"}`,
        type: draining ? "model_draining" : "model_not_loaded",
        code: acquired.reason,
      },
    },
    { status: 503 },
  );
}

/**
 * #278 (DF-05): release the lease when the client aborts, releasing
 * immediately if the request signal is already aborted. Returns the
 * listener so the non-body and throw paths can detach it; release() is
 * idempotent, so a double-settle (abort listener plus bound body) is safe.
 */
function attachLeaseAbortRelease(
  req: Request,
  lease: Lease,
  onSessionAbortRelease?: (() => void) | null,
): () => void {
  const onAbort = (): void => {
    lease.release();
    if (onSessionAbortRelease !== null && typeof onSessionAbortRelease === "function") {
      onSessionAbortRelease();
    }
  };
  if (req.signal.aborted) onAbort();
  else req.signal.addEventListener("abort", onAbort, { once: true });
  return onAbort;
}

/**
 * #278 (DF-05): stage the lease signal into the upstream fetch signal so a
 * forced commitUnload before headers aborts upstream. Composed after
 * maybeKvLookup because the warm-KV path rewrites init; forward() folds it
 * together with the client signal and the upstream budget unchanged.
 */
function composeLeaseIntoInit(
  context: ProxyContext,
  lease: Lease,
  acceptedDemand?: LocalEngineForwarder,
): void {
  if (acceptedDemand !== undefined) context.acceptedLocalDemand = acceptedDemand;
  context.init = {
    ...context.init,
    signal: composeAbortSignals(context.init.signal, lease.signal) ?? null,
  };
}

/**
 * #278 (DF-05): run the forward/persist pipeline and hand the residency
 * lease to the final response body. On a null body or any throw the lease is
 * released exactly once and the client-abort listener is detached; with a
 * body the lease lives until the bound stream settles (or is revoked).
 * Whenever the body is not handed off the session release runs in the
 * finally block, independent of whether a lease exists, since there is no
 * body binding to defer it.
 */
async function forwardAndBindResidencyLease(
  context: ProxyContext,
  lease: Lease | null,
  onClientAbort: (() => void) | null,
  onSessionRelease?: (() => void) | null,
): Promise<Response> {
  let handedOff = false;
  try {
    const upstream = await forward(context);
    try {
      await maybePersistKv(context, upstream);
    } catch (error) {
      warnKvStageFailure("persist", error);
    }
    const synthesizedSse = await maybeSynthesizeOmlxSseResponse(context, upstream);
    const translatedResponse = synthesizedSse ?? (await maybeTranslateResponse(context, upstream));
    const res = await maybePersistResponseCache(context, translatedResponse);
    if (lease !== null && res.body !== null) {
      handedOff = true;
      return new Response(
        bindLeaseToBody(res.body, lease, onSessionRelease !== null ? onSessionRelease : undefined),
        {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        },
      );
    }
    return res;
  } finally {
    releaseWarmHitLease(context);
    if (!handedOff) {
      releaseUnhandedResidency(context, lease, onClientAbort, onSessionRelease);
    }
  }
}

/**
 * #278 (DF-05): release the lease (when one was acquired) and the session
 * refcount (when one is held) for a request whose body never reached
 * bindLeaseToBody — a null body, a throw, or a lease-free route. The
 * session release runs regardless of lease nullness so peer and
 * workload-less requests cannot leak a refcount.
 */
function releaseUnhandedResidency(
  context: ProxyContext,
  lease: Lease | null,
  onClientAbort: (() => void) | null,
  onSessionRelease: (() => void) | null | undefined,
): void {
  if (lease !== null) {
    lease.release();
    if (onClientAbort !== null) {
      context.req.signal.removeEventListener("abort", onClientAbort);
    }
  }
  if (typeof onSessionRelease === "function") {
    onSessionRelease();
  }
}

type ProxySessionHandle = { ok: true; release: (() => void) | null; cancel: (() => void) | null };

/**
 * #520: a response-cache hit returns before session acquisition; refresh the
 * binding it served so a warm cache does not idle-expire it. Takes no ref and
 * no lease; only a session already bound to the hit's local workload is
 * touched; a peer route or a throwing registry is a no-op. Mirrors the
 * acquire-path gate (trimmedSessionId && sessionRegistry && leaseRegistry).
 */
function touchSessionOnCacheHit(
  sessionRegistry: SessionRefcounts | null,
  leaseRegistry: ResidencyLeases | null,
  sessionId: string | null,
  route: RoutedEntry | undefined,
): void {
  if (sessionId === null || sessionRegistry === null || leaseRegistry === null) return;
  if (route === undefined || route.isPeer === true) return;
  if (sessionId.length > MAX_SESSION_ID_LENGTH || !SESSION_ID_PATTERN.test(sessionId)) return;
  try {
    if (sessionRegistry.activeSessions(route.workload).includes(sessionId)) {
      sessionRegistry.touch(sessionId);
    }
  } catch (error: unknown) {
    console.warn(
      `[openaiProxy] session touch on response-cache hit failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * #278 (DF-05): validate and acquire a session, returning a 400 on
 * validation failure, a 409 on affinity conflict, or a `{ ok, release,
 * cancel }` handle for successful acquires. `release` ends the acquire
 * once the request is done; `cancel` undoes the acquire when residency
 * admission refuses the request, so a refused request neither binds a
 * fresh session nor extends an idle binding. Returns `null` when the
 * route is peer-routed or has no workload — peer routes bypass session
 * tracking, and workload-less requests bypass residency entirely.
 */
function acquireProxySession(
  sessionRegistry: SessionRefcounts,
  sessionId: string,
  route: RoutedEntry | undefined,
): Response | ProxySessionHandle | null {
  if (route?.isPeer === true) return null;
  if (sessionId.length > MAX_SESSION_ID_LENGTH) {
    return Response.json(
      {
        error: {
          message: `session ID exceeds maximum length of ${String(MAX_SESSION_ID_LENGTH)}`,
          type: "session_id_invalid",
          code: "InvalidSessionId",
        },
      },
      { status: 400 },
    );
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    return Response.json(
      {
        error: {
          message: `session ID contains invalid characters`,
          type: "session_id_invalid",
          code: "InvalidSessionId",
        },
      },
      { status: 400 },
    );
  }
  const workload = route?.workload;
  if (workload === undefined) return { ok: true, release: null, cancel: null };
  const sessionAcquireResult = sessionRegistry.acquire(sessionId, workload);
  if (!sessionAcquireResult.ok) {
    return Response.json(
      {
        error: {
          message: `session ${sessionId} bound to ${sessionAcquireResult.boundWorkload}`,
          type: "session_affinity_conflict",
          code: "AffinityConflict",
        },
      },
      { status: 409 },
    );
  }
  let released = false;
  const { generation } = sessionAcquireResult;
  const release = (): void => {
    if (released) return;
    released = true;
    sessionRegistry.release(sessionId, generation);
  };
  const cancel = (): void => {
    if (released) return;
    released = true;
    if (sessionRegistry.cancelAcquire !== undefined) {
      sessionRegistry.cancelAcquire(sessionId, generation);
    } else {
      sessionRegistry.release(sessionId, generation);
    }
  };
  return { ok: true, release, cancel };
}

function sanitizeForwardBody(context: ProxyContext): void {
  stripVendorFieldsFromBody(context);
  sanitizeLibosmosGreedyFromBody(context);
}

function exactLocalModelRun(expected: DeclaredModelEntryV1): DeclaredModelEntryV1 | undefined {
  const [declaration, duplicate] = validatedDeclaredModelEntries().filter(
    (entry) => entry.id === expected.id,
  );
  return duplicate === undefined &&
    declaration?.ownerNodeId === LOCAL_NODE_NAME &&
    declaration.ownerNodeId === expected.ownerNodeId &&
    declaration.workload === expected.workload &&
    declaration.kind === expected.kind &&
    declaration.kind === "ModelRun"
    ? declaration
    : undefined;
}

function exactOwnerContext(req: Request, resolved: ResolvedEnv, bodyText: string): ProxyContext {
  const url = new URL(req.url);
  return {
    req,
    resolved,
    target: `${llamaEndpoint(resolved)}${url.pathname}${url.search}`,
    pathname: url.pathname,
    search: url.search,
    bodyText,
    init: { method: req.method, headers: proxyForwardHeaders(req), body: bodyText },
  };
}

function excessiveOwnerBody(req: Request, bodyText: string): boolean {
  return (
    declaresOversizedJsonBody(req, MAX_JSON_BODY_BYTES) ||
    Buffer.byteLength(bodyText) > MAX_JSON_BODY_BYTES
  );
}

/** Unified ingress has already selected an exact id without a catalog route. */
export function forwardExactLocalColdCompletion(
  req: Request,
  resolved: ResolvedEnv,
  expected: DeclaredModelEntryV1,
  bodyText: string,
  owner: ColdEngineForwarder,
): Promise<Response> {
  const model = expected.id;
  const declaration = exactLocalModelRun(expected);
  if (
    new URL(req.url).pathname !== "/v1/completions" ||
    requestedModelFromBody(bodyText) !== model ||
    declaration === undefined ||
    defaultTargetModelIds(resolved).has(model) ||
    (getRouteMap(resolved).candidates.get(model)?.length ?? 0) > 0
  ) {
    return Promise.resolve(declaredNotLoadedResponse(model, expected, bodyText));
  }
  if (excessiveOwnerBody(req, bodyText)) {
    return Promise.resolve(new Response("Payload Too Large", { status: 413 }));
  }
  const unavailable = declaredUnavailableRejectionFor(model, resolved);
  if (unavailable !== null) return Promise.resolve(unavailable);
  const context = coldOwnerRoute(exactOwnerContext(req, resolved, bodyText), declaration);
  if (context instanceof Response) return Promise.resolve(context);
  sanitizeForwardBody(context);
  return forwardColdOwner(context, context.coldRoute, owner);
}

type SelectedLocalChatRoute = { endpoint: string; epoch: string };

function findSelectedLocalChatRoute(
  context: ProxyContext,
  declaration: DeclaredModelEntryV1,
  selected: SelectedLocalChatRoute,
): RoutedEntry | undefined {
  const endpoint = URL.parse(selected.endpoint);
  if (endpoint?.protocol !== "http:" || endpoint.pathname !== "/") return undefined;
  const matching = (getRouteMap(context.resolved).candidates.get(declaration.id) ?? []).find(
    ({ entry }) =>
      entry.isPeer !== true &&
      entry.kind === "ModelRun" &&
      entry.engine === "llamacpp" &&
      entry.workload === declaration.workload &&
      `pid:${String(entry.pid)}` === selected.epoch &&
      URL.parse(targetForEntry(entry, context.pathname, ""))?.origin === endpoint.origin,
  )?.entry;
  return matching === undefined
    ? undefined
    : { ...matching, target: targetForEntry(matching, context.pathname, "") };
}

/** The unified selector and the owner must agree on the exact local deployment. */
export function forwardExactLocalCountedChat(options: {
  req: Request;
  resolved: ResolvedEnv;
  expected: DeclaredModelEntryV1;
  bodyText: string;
  owner: ColdEngineForwarder;
  deadlineMs: number;
  selected?: SelectedLocalChatRoute;
}): Promise<Response> | undefined {
  const { req, resolved, expected, bodyText, owner, deadlineMs, selected } = options;
  const context = exactOwnerContext(req, resolved, bodyText);
  if (!localCountedChatRequest(context) || owner.canCountLocalChat?.(expected) !== true)
    return undefined;
  const model = expected.id;
  const declaration = exactLocalModelRun(expected);
  const refuse = (): Promise<Response> =>
    Promise.resolve(declaredNotLoadedResponse(model, expected, bodyText));
  if (declaration === undefined || requestedModelFromBody(bodyText) !== model) return refuse();
  if (excessiveOwnerBody(req, bodyText)) {
    return Promise.resolve(new Response("Payload Too Large", { status: 413 }));
  }
  const unavailable = declaredUnavailableRejectionFor(model, resolved);
  if (unavailable !== null) return Promise.resolve(unavailable);
  sanitizeForwardBody(context);
  if (selected === undefined) {
    if (
      defaultTargetModelIds(resolved).has(model) ||
      (getRouteMap(resolved).candidates.get(model)?.length ?? 0) > 0
    )
      return refuse();
    const route = coldOwnerRoute(context, declaration);
    return route instanceof Response
      ? Promise.resolve(route)
      : forwardColdOwner(route, route.coldRoute, owner, { deadlineMs });
  }

  const route = findSelectedLocalChatRoute(context, declaration, selected);
  if (declaration.state !== "ready" || route === undefined || !routeStillOwned(route, resolved)) {
    return refuse();
  }
  return forwardColdOwner(context, { path: "/v1/chat/completions", declaration }, owner, {
    deadlineMs,
    stillOwnsTarget: () => routeStillOwned(route, resolved),
  });
}

function prepareProxyForward(context: ProxyContext): Promise<Response> | undefined {
  if (context.route?.isPeer && requestBodyContainsOmlxRequestHandle(context.bodyText)) {
    return Promise.resolve(
      Response.json({ error: "cross-node slot ops not supported" }, { status: 400 }),
    );
  }
  const refused = libosmosCapabilityRefusal(context);
  if (refused !== undefined) return Promise.resolve(refused);
  sanitizeForwardBody(context);
  const { trustedColdOwner, coldRoute, route } = context;
  if (trustedColdOwner === undefined) return undefined;
  if (coldRoute !== undefined) return forwardColdOwner(context, coldRoute, trustedColdOwner);
  if (
    trustedColdOwner.canCountLocalChat === undefined ||
    !localCountedChatRequest(context) ||
    route === undefined ||
    route.isPeer === true ||
    route.kind !== "ModelRun" ||
    route.engine !== "llamacpp" ||
    context.bodyText === undefined ||
    requestedModelFromBody(context.bodyText) !== route.model
  )
    return undefined;
  const declaration = declaredModelBinding(route.model, context.resolved);
  return declaration?.state === "ready" &&
    declaration.ownerNodeId === LOCAL_NODE_NAME &&
    declaration.workload === route.workload &&
    trustedColdOwner.canCountLocalChat(declaration) &&
    routeStillOwned(route, context.resolved)
    ? forwardColdOwner(context, { path: "/v1/chat/completions", declaration }, trustedColdOwner, {
        stillOwnsTarget: () => routeStillOwned(route, context.resolved),
      })
    : undefined;
}

function applyProxyOptions(context: ProxyContext, opts: ProxyOpenAIOptions): void {
  if (opts.trustedColdOwner !== undefined) context.trustedColdOwner = opts.trustedColdOwner;
  const preferred = opts.preferredWorkload;
  if (preferred !== undefined && preferred.length > 0) {
    context.preferredWorkload = preferred;
  }
}

/**
 * #520: attach the session-affinity predicate to a parsed request context. Set
 * only when the session id is valid and both the session and lease registries
 * are installed; an invalid or absent id leaves no affinity (the 400 path in
 * acquireProxySession still runs for a non-null id).
 */
function attachSessionAffinity(
  context: ProxyContext,
  trimmedSessionId: string | null,
  sessionRegistry: SessionRefcounts | null,
  leaseRegistry: ResidencyLeases | null,
): void {
  if (
    trimmedSessionId === null ||
    trimmedSessionId.length > MAX_SESSION_ID_LENGTH ||
    !SESSION_ID_PATTERN.test(trimmedSessionId) ||
    sessionRegistry === null ||
    leaseRegistry === null
  ) {
    return;
  }
  const boundSessionId = trimmedSessionId;
  const affinityRegistry = sessionRegistry;
  context.sessionAffinity = (workload: string): boolean =>
    affinityRegistry.activeSessions(workload).includes(boundSessionId);
}

/**
 * Proxy an OpenAI-style request (chat/completions, completions,
 * embeddings, etc.) to the local llama-server. JSON bodies can route
 * by `model` across live workloads, and Bun/Node fetch responses are
 * returned as a fresh ReadableStream so SSE streams work out of the box.
 *
 * #520 session affinity: the session header and both residency seams (the
 * session-refcount and DF-05 lease registries) are read once per request,
 * before route resolution, and the same snapshot drives session-affinity
 * routing, session acquisition and lease acquisition. Affinity applies only
 * when both seams are installed and the session id is valid; an invalid id
 * gets no affinity and still hits the 400 in acquireProxySession. Only local
 * candidates are consulted: peer candidates are never queried, and a peer
 * whose workload id equals a bound name is never preferred (peer routes hold
 * no session refcount). A withdrawn bound workload is not a candidate; a bound
 * candidate must pass its readiness verdict, otherwise selection is unchanged
 * and acquisition refuses with 409 (not a warming 503). Bound sessions stay on
 * their experimental workload: affinity wins over #518 experimental ordering
 * and fallback exclusion, but cannot resurrect routes that orderedProxyRoutes
 * dropped. A response-cache hit returns before acquisition; it refreshes the
 * binding it served through touchSessionOnCacheHit so a warm cache does not
 * idle-expire the session, taking no ref and no lease.
 */
export async function proxyOpenAI(
  req: Request,
  resolved: ResolvedEnv = resolveEnv(),
  opts: ProxyOpenAIOptions = {},
): Promise<Response> {
  const sessionHeader = req.headers.get(SESSION_HEADER);
  const trimmedSessionId =
    sessionHeader === null || sessionHeader.trim() === "" ? null : sessionHeader.trim();
  const sessionRegistry = currentSessionRefcounts();
  const leaseRegistry = getResidencyLeaseRegistry();

  const parsed = await parseIncoming(req, resolved);
  if (parsed instanceof Response) return parsed;
  applyProxyOptions(parsed, opts);
  attachSessionAffinity(parsed, trimmedSessionId, sessionRegistry, leaseRegistry);
  const routed = await resolveRoute(parsed);
  if (routed instanceof Response) return routed;
  const earlyResponse = prepareProxyForward(routed);
  if (earlyResponse !== undefined) return await earlyResponse;
  let withResponseCacheLookup = routed;
  try {
    withResponseCacheLookup = await maybeResponseCacheLookup(routed);
  } catch (error) {
    // A cache DB failure (e.g. SQLITE_BUSY) must never 500 a chat — degrade to
    // a cold miss using the unchanged routed context and fall through to upstream.
    warnResponseCacheStageFailure("lookup", error);
  }
  if (withResponseCacheLookup.responseCacheHit) {
    touchSessionOnCacheHit(
      sessionRegistry,
      leaseRegistry,
      trimmedSessionId,
      withResponseCacheLookup.route,
    );
    return withResponseCacheLookup.responseCacheHit;
  }

  const demandCheck = checkLocalDemandBeforeLease(
    withResponseCacheLookup,
    trimmedSessionId !== null,
  );
  if (demandCheck instanceof Response) return demandCheck;

  const sessionResult =
    trimmedSessionId !== null && sessionRegistry !== null && leaseRegistry !== null
      ? acquireProxySession(sessionRegistry, trimmedSessionId, withResponseCacheLookup.route)
      : null;
  if (sessionResult instanceof Response) return sessionResult;

  const prepared = prepareSessionAndLease(
    req,
    withResponseCacheLookup,
    sessionResult,
    sessionRegistry,
    leaseRegistry,
    trimmedSessionId,
  );
  if (prepared instanceof Response) return prepared;

  const withKvLookup = await withKvFallback(withResponseCacheLookup);
  if (prepared.lease !== null) composeLeaseIntoInit(withKvLookup, prepared.lease, demandCheck);
  return await forwardAndBindResidencyLease(
    withKvLookup,
    prepared.lease,
    prepared.onClientAbort,
    prepared.onSessionRelease,
  );
}

function checkLocalDemandBeforeLease(
  context: ProxyContext,
  pinned: boolean,
): LocalEngineForwarder | Response | undefined {
  if (context.req.method !== "POST" || context.route?.isPeer === true) return undefined;
  const forwarder = getLocalEngineForwarder();
  if (forwarder?.checkDemand === undefined) return undefined;
  return (
    forwarder.checkDemand({
      target: context.target,
      body: context.bodyText ?? null,
      pinned,
      principal: { bearer: context.req.headers.get("authorization") },
      ...omitUndefined({ workload: context.route?.workload }),
    }) ?? forwarder
  );
}

/**
 * #278 (DF-05): run KV lookup with fallback to unchanged context on
 * failure (e.g. SQLITE_BUSY). The caller must compose the lease signal
 * into init and forward with the result.
 */
async function withKvFallback(routed: ProxyContext): Promise<ProxyContext> {
  try {
    return await maybeKvLookup(routed);
  } catch (error) {
    warnKvStageFailure("lookup", error);
    return routed;
  }
}

/**
 * #278 (DF-05): prepare session acquisition and residency lease for a
 * request that has passed cache lookup. Returns a 409/503 refusal or a
 * prepared context with lease, abort handler, and session release
 * callback. An admission refusal undoes the session acquire (cancel)
 * rather than releasing it, so a refused request neither binds a fresh
 * session nor extends an idle binding.
 */
function prepareSessionAndLease(
  req: Request,
  routed: ProxyContext,
  sessionResult: ProxySessionHandle | null,
  sessionRegistry: SessionRefcounts | null,
  leaseRegistry: ResidencyLeases | null,
  trimmedSessionId: string | null,
):
  | Response
  | {
      lease: Lease | null;
      onClientAbort: (() => void) | null;
      onSessionRelease: (() => void) | null;
    } {
  const hasBothSeams =
    trimmedSessionId !== null && sessionRegistry !== null && sessionResult !== null;

  // #278 (DF-05): acquire before maybeKvLookup so a refused or draining
  // request never runs applyWarmKvHit (slot restore, KV row reserve, slot
  // allocator), and cache hits never need a lease.
  const admission = acquireProxyResidencyLease(leaseRegistry, routed.route);
  if (admission instanceof Response) {
    if (hasBothSeams) {
      sessionResult.cancel?.();
    }
    return admission;
  }
  const lease = admission;
  const onSessionRelease = hasBothSeams ? (sessionResult.release ?? null) : null;
  const onClientAbort =
    lease === null ? null : attachLeaseAbortRelease(req, lease, onSessionRelease);
  return { lease, onClientAbort, onSessionRelease };
}
