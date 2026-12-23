import { z } from "zod";

import type { ResidencyApplyProfileResult } from "../residency/apply-profile.js";

import { countedChatKind, reasoningChatControlsSchema } from "../residency/counted-chat-shape.js";
import {
  createFleetSequenceShadow,
  type FleetSequenceShadowOptions,
  stripFleetSequenceHeaders,
} from "./managed-fleet-sequence-shadow.js";

const activationMode = z.enum(["on-demand", "resident-only"]).optional();

export interface ManagedProfileDemandBinding {
  alias: string;
  ownerNodeId: string;
  profile: string;
  workload: string;
  activationMode?: z.infer<typeof activationMode>;
  activationWaitMs?: number;
}
export interface ManagedProfileDemandState {
  ownerNodeId: string;
  ledger: "available" | "unavailable";
  profile: { kind: "selected"; profile: string } | { kind: "switching" | "unselected" | "unknown" };
  claims: { workload: string; state: "resident" | "pending" | "uncertain" }[];
  leases: { workload: string; phase: "open" | "draining" | "unloaded" }[] | null;
}
export interface ManagedProfileDemandOwner {
  readState(signal: AbortSignal): Promise<ManagedProfileDemandState | undefined>;
  apply(profile: string, from?: string): Promise<ResidencyApplyProfileResult>;
  hasServingModel(alias: string, signal: AbortSignal): Promise<boolean>;
  chat(req: Request): Promise<Response>;
}
interface OwnerAttemptObservation {
  selectedProfile?: string;
  ownerStatusAtMs: number;
  applyStartedAtMs: number;
  applySettledAtMs: number;
  operationId?: string;
}

export type ManagedProfileParkingEvent =
  | {
      kind: "park";
      requestId: number;
      ownerNodeId: string;
      profile: string;
      arrivedAtMs: number;
      atMs: number;
      parkDeadlineMs: number;
      ownerAttempt?: OwnerAttemptObservation;
    }
  | { kind: "retry"; requestId: number; atMs: number }
  | {
      kind: "leave";
      requestId: number;
      atMs: number;
      outcome: "activated" | "cancelled" | "expired" | "refused";
      ownerAttempt?: OwnerAttemptObservation;
    };

export interface ManagedProfileDemandGatewayOptions {
  bindings: readonly ManagedProfileDemandBinding[];
  ownerFor(ownerNodeId: string): ManagedProfileDemandOwner | undefined;
  fallback(req: Request): Promise<Response> | Response;
  observeParking?: (event: Readonly<ManagedProfileParkingEvent>) => undefined;
  sequenceShadow?: FleetSequenceShadowOptions;
  limits?: {
    maxBodyBytes?: number;
    bodyReadMs?: number;
    maxWaitingPerOwner?: number;
    waitMs?: number;
    busyRetryWaitMs?: number;
  };
}

const CHAT_PATH = "/v1/chat/completions";
const MAX_OWNER_PROBE_MS = 5_000;
const MAX_BINDING_ACTIVATION_WAIT_MS = 600_000;
const MAX_RETRY_SECONDS = 30;
const MAX_BUSY_RETRY_WAIT_MS = 240_000;

const chatMessage = z.strictObject({
  role: z.enum(["system", "developer", "user", "assistant"]),
  content: z.string(),
  name: z.string().min(1).max(256).optional(),
});
const count = z.number().int().positive().optional();
const textChat = reasoningChatControlsSchema
  .extend({
    model: z.string(),
    messages: z.array(chatMessage).min(1),
    n: z.literal(1).optional(),
    max_tokens: count,
    max_completion_tokens: count,
    stream: z.boolean().optional(),
    stream_options: z.strictObject({ include_usage: z.boolean() }).optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    seed: z.number().int().optional(),
    stop: z.union([z.string(), z.array(z.string()).min(1).max(4)]).optional(),
    frequency_penalty: z.number().min(-2).max(2).optional(),
    presence_penalty: z.number().min(-2).max(2).optional(),
  })
  .strict()
  .refine((body) => body.stream_options === undefined || body.stream === true);

const textParts = z
  .array(z.strictObject({ type: z.literal("text"), text: z.string() }))
  .min(1)
  .max(256);

function normalizeTextParts(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const messages = body["messages"];
  if (!Array.isArray(messages)) return body;
  const normalized: unknown[] = [];
  for (const message of messages as unknown[]) {
    if (
      typeof message !== "object" ||
      message === null ||
      !("content" in message) ||
      !Array.isArray(message.content)
    ) {
      normalized.push(message);
      continue;
    }
    const parsed = textParts.safeParse(message.content);
    if (!parsed.success) return undefined;
    normalized.push({ ...message, content: parsed.data.map(({ text }) => text).join("") });
  }
  return { ...body, messages: normalized };
}

function requestSupported(req: Request, body: Record<string, unknown>): boolean {
  if (new URL(req.url).search !== "" || req.headers.has("x-llamactl-session")) return false;
  // The owner still receives the original chat JSON, including part boundaries.
  const normalized = normalizeTextParts(body);
  if (normalized === undefined) return false;
  if (textChat.safeParse(normalized).success) return true;
  return (
    (body["n"] === undefined || body["n"] === 1) &&
    count.safeParse(body["max_tokens"]).success &&
    count.safeParse(body["max_completion_tokens"]).success &&
    countedChatKind(normalized) === "function-tools"
  );
}

type Failure = { status: number; code: string; retrySeconds?: number; preSwitchBusy?: true };
type Activation = ({ state: ManagedProfileDemandState } | Failure) & {
  ownerAttempt?: OwnerAttemptObservation;
};

const warming = { status: 503, code: "managed_profile_warming", retrySeconds: 1 };
const unverified = { status: 503, code: "managed_profile_unverified" };
const unavailable = { status: 503, code: "managed_profile_owner_unavailable" };
const notResident = { status: 503, code: "managed_profile_not_resident" };
const cancelled = { status: 499, code: "request_cancelled" };

function busy(retryAfterMs = 1_000): Failure {
  const retrySeconds = Number.isFinite(retryAfterMs)
    ? Math.min(MAX_RETRY_SECONDS, Math.max(1, Math.ceil(retryAfterMs / 1_000)))
    : 1;
  return { status: 429, code: "managed_profile_busy", retrySeconds };
}

function reject({ status, code, retrySeconds }: Failure): Response {
  return Response.json(
    { error: { type: status === 429 ? "overloaded_error" : "managed_profile_demand", code } },
    {
      status,
      headers: {
        "cache-control": "no-store",
        ...(retrySeconds === undefined ? {} : { "retry-after": String(retrySeconds) }),
      },
    },
  );
}

function switchFailure(result: ResidencyApplyProfileResult): Failure | undefined {
  if (result.outcome === "cancelled") return { status: 503, code: "managed_profile_cancelled" };
  const refusal = result.refusal;
  if (refusal?.reason === "ReservationDeadlineExceeded") {
    // A retry cannot recover the original first-response budget.
    return { status: 429, code: "managed_profile_busy" };
  }
  if (
    result.outcome === "busy" ||
    refusal?.reason === "Busy" ||
    refusal?.reason === "NodeBusy" ||
    refusal?.reason === "ProfileSelectionChanged" ||
    refusal?.retryAfterMs !== undefined ||
    result.steps.some(
      (step) => step.status === "failed" && (step.action === "fence" || step.action === "drain"),
    )
  ) {
    return busy(refusal?.retryAfterMs);
  }
  if (refusal?.reason === "ManagedProfileUnverified") return unverified;
  if (!result.ok || !["noop", "stops-and-starts-ran"].includes(result.outcome)) {
    return { status: 503, code: "managed_profile_switch_failed" };
  }
  return undefined;
}

function canReadState(
  state: ManagedProfileDemandState | undefined,
  ownerNodeId: string,
): state is ManagedProfileDemandState {
  return (
    state?.ownerNodeId === ownerNodeId && state.ledger === "available" && state.leases !== null
  );
}

function selectedProfile(state: ManagedProfileDemandState): string | undefined {
  return state.profile.kind === "selected" ? state.profile.profile : undefined;
}

function checkServingState(
  state: ManagedProfileDemandState | undefined,
  binding: ManagedProfileDemandBinding,
): Failure | undefined {
  if (!canReadState(state, binding.ownerNodeId) || state.profile.kind === "unknown") {
    return unverified;
  }
  if (state.profile.kind === "switching") return busy();
  const residentOnly = binding.activationMode === "resident-only";
  if (selectedProfile(state) !== binding.profile) return residentOnly ? notResident : unverified;
  if (residentOnly && hasClearUnload(state, binding.workload)) return notResident;
  const claims = state.claims.filter((claim) => claim.workload === binding.workload);
  if (claims.length > 1 || claims[0]?.state === "uncertain") return unverified;
  const lease = state.leases?.find((row) => row.workload === binding.workload);
  return claims[0]?.state !== "resident" || lease?.phase !== "open" ? warming : undefined;
}

interface Flight {
  binding: ManagedProfileDemandBinding;
  waiters: Set<(activation: Activation) => void>;
}

interface OwnerLane {
  flight?: Flight;
  uncertain?: ManagedProfileDemandBinding;
  parked: number;
  observeParking: boolean;
}

function bounded<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, rejectOperation) => {
    const onAbort = (): void => {
      rejectOperation(new Error("owner read deadline exceeded"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve()
      .then(operation)
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          rejectOperation(
            error instanceof Error ? error : new Error("owner read failed", { cause: error }),
          );
        },
      );
  });
}

async function readOwner(
  owner: ManagedProfileDemandOwner,
  signal: AbortSignal,
): Promise<ManagedProfileDemandState | undefined> {
  try {
    return await bounded(() => owner.readState(signal), signal);
  } catch {
    return undefined;
  }
}

function hasClearUnload(state: ManagedProfileDemandState, workload: string): boolean {
  return (
    !state.claims.some((claim) => claim.workload === workload || claim.state === "uncertain") &&
    state.leases?.some((lease) => lease.workload === workload && lease.phase === "unloaded") ===
      true
  );
}

function isPreSwitchHandoffBusy(
  result: ResidencyApplyProfileResult,
  from: string | undefined,
): boolean {
  return (
    !result.ok &&
    result.outcome === "busy" &&
    result.refusal?.reason === "NodeBusy" &&
    from !== undefined &&
    result.from === from &&
    result.to !== from &&
    result.steps.length === 0 &&
    result.deferred.length === 0 &&
    result.busy === undefined &&
    result.controllerPid === undefined &&
    (result.operationId === undefined || result.operationId === null) &&
    (result.inFlightOperationId === undefined || result.inFlightOperationId === null)
  );
}

function observeOwnerAttempt(
  result: ResidencyApplyProfileResult,
  selectedProfile: string | undefined,
  ownerStatusAtMs: number | undefined,
  applyStartedAtMs: number | undefined,
): { ownerAttempt?: OwnerAttemptObservation } {
  if (ownerStatusAtMs === undefined || applyStartedAtMs === undefined) return {};
  return {
    ownerAttempt: {
      ...(selectedProfile === undefined ? {} : { selectedProfile }),
      ownerStatusAtMs,
      applyStartedAtMs,
      applySettledAtMs: performance.now(),
      ...(typeof result.operationId === "string" ? { operationId: result.operationId } : {}),
    },
  };
}

async function applyOnce(
  owner: ManagedProfileDemandOwner,
  lane: OwnerLane,
  binding: ManagedProfileDemandBinding,
  from: string | undefined,
  ownerStatusAtMs: number | undefined,
): Promise<Activation> {
  let result: ResidencyApplyProfileResult;
  const applyStartedAtMs = ownerStatusAtMs === undefined ? undefined : performance.now();
  try {
    // Do not tie the owner's wet RPC to an individual HTTP request.
    result = await owner.apply(binding.profile, from);
    if (result.node !== binding.ownerNodeId || result.to !== binding.profile || result.dryRun) {
      lane.uncertain = binding;
      return unverified;
    }
  } catch {
    lane.uncertain = binding;
    return unverified;
  }

  const observation = observeOwnerAttempt(result, from, ownerStatusAtMs, applyStartedAtMs);
  const failure = switchFailure(result);
  if (failure !== undefined) {
    return {
      ...failure,
      ...observation,
      ...(isPreSwitchHandoffBusy(result, from) ? { preSwitchBusy: true } : {}),
    };
  }
  const fresh = await readOwner(owner, AbortSignal.timeout(MAX_OWNER_PROBE_MS));
  return fresh === undefined
    ? { ...unavailable, ...observation }
    : { state: fresh, ...observation };
}

async function activate(
  owner: ManagedProfileDemandOwner,
  lane: OwnerLane,
  flight: Flight,
): Promise<Activation> {
  const { binding } = flight;
  const state = await readOwner(owner, AbortSignal.timeout(MAX_OWNER_PROBE_MS));
  const ownerStatusAtMs = lane.observeParking ? performance.now() : undefined;
  if (state === undefined) return unavailable;
  if (!canReadState(state, binding.ownerNodeId) || state.profile.kind === "unknown") {
    return unverified;
  }
  if (state.profile.kind === "switching") return busy();
  if (lane.uncertain !== undefined) {
    // A selected profile alone cannot resolve a lost same-profile repair.
    if (checkServingState(state, lane.uncertain) !== undefined) return unverified;
    delete lane.uncertain;
  }
  const from = selectedProfile(state);
  if (from === binding.profile && !hasClearUnload(state, binding.workload)) return { state };
  if (flight.waiters.size === 0) return cancelled;
  return await applyOnce(owner, lane, binding, from, ownerStatusAtMs);
}

function waitForActivation(
  flight: Flight,
  signal: AbortSignal,
  client: AbortSignal,
): Promise<Activation> {
  return new Promise((resolve) => {
    const finish = (activation: Activation): void => {
      signal.removeEventListener("abort", onAbort);
      flight.waiters.delete(finish);
      resolve(activation);
    };
    const onAbort = (): void => {
      finish(client.aborted ? cancelled : warming);
    };
    if (signal.aborted) onAbort();
    else {
      flight.waiters.add(finish);
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function activationFor(
  owner: ManagedProfileDemandOwner,
  lane: OwnerLane,
  binding: ManagedProfileDemandBinding,
  signal: AbortSignal,
  client: AbortSignal,
  maxWaiting: number,
  allowIncumbent: boolean,
): Promise<Activation> {
  const active = lane.flight;
  if (active !== undefined) {
    if (active.binding.profile !== binding.profile) {
      if (!allowIncumbent || lane.parked === 0) return Promise.resolve(busy());
      const probe = AbortSignal.any([signal, AbortSignal.timeout(MAX_OWNER_PROBE_MS)]);
      return readOwner(owner, probe).then((state) =>
        state !== undefined &&
        lane.uncertain === undefined &&
        checkServingState(state, binding) === undefined
          ? { state }
          : busy(),
      );
    }
    if (active.waiters.size >= maxWaiting) return Promise.resolve(busy());
    return waitForActivation(active, signal, client);
  }
  const flight: Flight = { binding, waiters: new Set() };
  lane.flight = flight;
  const waiting = waitForActivation(flight, signal, client);
  const settle = (activation: Activation): void => {
    delete lane.flight;
    for (const waiter of flight.waiters) waiter(activation);
  };
  void activate(owner, lane, flight).then(settle, () => {
    settle(unavailable);
  });
  return waiting;
}

type BodyRead = { text: string } | Failure;

function bodyInterrupted(req: Request, signal: AbortSignal): Failure | undefined {
  if (req.signal.aborted) return cancelled;
  if (signal.aborted) return { status: 408, code: "chat_body_read_timed_out" };
}

async function readBody(req: Request, limit: number, signal: AbortSignal): Promise<BodyRead> {
  const invalid = { status: 400, code: "invalid_chat_request" };
  const oversize = { status: 413, code: "chat_request_too_large" };
  if (req.body === null) return invalid;
  const reader = req.body.getReader();
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let text = "";
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const interrupted = bodyInterrupted(req, signal);
      if (interrupted !== undefined) return interrupted;
      if (done) return { text: text + decoder.decode() };
      bytes += value.byteLength;
      if (bytes > limit) return oversize;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return bodyInterrupted(req, signal) ?? invalid;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function chatBody(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
}

function rebuild(req: Request, body: string): Request {
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body,
    signal: req.signal,
  });
}

function bound(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError("invalid managed profile demand gateway limit");
  }
  return value;
}

type CheckedLimits = Required<
  Omit<NonNullable<ManagedProfileDemandGatewayOptions["limits"]>, "busyRetryWaitMs">
> & {
  busyRetryWaitMs: number | undefined;
};

function checkLimits(limits: ManagedProfileDemandGatewayOptions["limits"]): CheckedLimits {
  return {
    maxBodyBytes: bound(limits?.maxBodyBytes, 1024 * 1024, 10 * 1024 * 1024),
    bodyReadMs: bound(limits?.bodyReadMs, 5_000, 30_000),
    maxWaitingPerOwner: bound(limits?.maxWaitingPerOwner, 8, 64),
    waitMs: bound(limits?.waitMs, 90_000, 240_000),
    busyRetryWaitMs:
      limits?.busyRetryWaitMs === undefined
        ? undefined
        : bound(limits.busyRetryWaitMs, 0, MAX_BUSY_RETRY_WAIT_MS),
  };
}

function mappedBindings(
  bindings: readonly ManagedProfileDemandBinding[],
): Map<string, ManagedProfileDemandBinding> {
  const map = new Map<string, ManagedProfileDemandBinding>();
  for (const binding of bindings) {
    const fields = [binding.alias, binding.ownerNodeId, binding.profile, binding.workload];
    if (
      fields.some((field) => field.length === 0 || field !== field.trim()) ||
      map.has(binding.alias) ||
      binding.ownerNodeId === "all"
    ) {
      throw new Error(
        "managed profile demand bindings must have unique exact aliases and named owners",
      );
    }
    if (!activationMode.safeParse(binding.activationMode).success) {
      throw new Error("invalid managed profile demand activation mode");
    }
    if (binding.activationWaitMs !== undefined) {
      bound(binding.activationWaitMs, 90_000, MAX_BINDING_ACTIVATION_WAIT_MS);
    }
    map.set(binding.alias, { ...binding });
  }
  return map;
}

function waitingInterrupted(req: Request, signal: AbortSignal): Failure | undefined {
  if (req.signal.aborted) return cancelled;
  if (signal.aborted) return warming;
}

async function verifyServing(
  owner: ManagedProfileDemandOwner,
  binding: ManagedProfileDemandBinding,
  activation: Activation,
  req: Request,
  signal: AbortSignal,
): Promise<Failure | undefined> {
  const interrupted = waitingInterrupted(req, signal);
  if (interrupted !== undefined) return interrupted;
  if (!("state" in activation)) return activation;
  const initial = checkServingState(activation.state, binding);
  if (initial !== undefined) return initial;
  try {
    if (!(await bounded(() => owner.hasServingModel(binding.alias, signal), signal)))
      return warming;
    const state = await readOwner(owner, signal);
    return waitingInterrupted(req, signal) ?? checkServingState(state, binding);
  } catch {
    return waitingInterrupted(req, signal) ?? unavailable;
  }
}

async function serveActivated(
  owner: ManagedProfileDemandOwner,
  binding: ManagedProfileDemandBinding,
  activation: Activation,
  request: Request,
  signal: AbortSignal,
): Promise<Response> {
  const failure = await verifyServing(owner, binding, activation, request, signal);
  const blocked = failure ?? waitingInterrupted(request, signal);
  if (blocked !== undefined) return reject(blocked);
  // Owner's ingress takes the workload lease and revalidates its local target.
  try {
    return await owner.chat(request);
  } catch {
    return reject(request.signal.aborted ? cancelled : unavailable);
  }
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

type ParsedChat = { body: Record<string, unknown>; text: string } | Failure;

interface ParkingObservation {
  arrivedAtMs: number;
  nextId(): number;
  emit(event: ManagedProfileParkingEvent): void;
}

function startParkingObservation(
  observation: ParkingObservation,
  binding: ManagedProfileDemandBinding,
  busyRetryWaitMs: number,
  ownerAttempt: OwnerAttemptObservation | undefined,
): { retry(): void; leave(activation: Activation, client: AbortSignal, timer: AbortSignal): void } {
  const requestId = observation.nextId();
  const atMs = performance.now();
  observation.emit({
    kind: "park",
    requestId,
    ownerNodeId: binding.ownerNodeId,
    profile: binding.profile,
    arrivedAtMs: observation.arrivedAtMs,
    atMs,
    parkDeadlineMs: atMs + busyRetryWaitMs,
    ...(ownerAttempt === undefined ? {} : { ownerAttempt }),
  });
  return {
    retry(): void {
      observation.emit({ kind: "retry", requestId, atMs: performance.now() });
    },
    leave(activation, client, timer): void {
      let outcome: "activated" | "cancelled" | "expired" | "refused" = "refused";
      if (client.aborted) outcome = "cancelled";
      else if (timer.aborted) outcome = "expired";
      else if ("state" in activation) outcome = "activated";
      observation.emit({
        kind: "leave",
        requestId,
        atMs: performance.now(),
        outcome,
        ...(activation.ownerAttempt === undefined ? {} : { ownerAttempt: activation.ownerAttempt }),
      });
    },
  };
}

async function observeResident(
  owner: ManagedProfileDemandOwner,
  lane: OwnerLane,
  signal: AbortSignal,
): Promise<Activation> {
  const state = await readOwner(owner, signal);
  if (state === undefined) return unavailable;
  if (lane.uncertain !== undefined && checkServingState(state, lane.uncertain) !== undefined) {
    return unverified;
  }
  return { state };
}

async function activateForRequest(
  owner: ManagedProfileDemandOwner,
  lane: OwnerLane,
  binding: ManagedProfileDemandBinding,
  request: Request,
  limits: CheckedLimits,
  observation: ParkingObservation | undefined,
): Promise<{ activation: Activation; signal: AbortSignal }> {
  const client = request.signal;
  const waitMs = binding.activationWaitMs ?? limits.waitMs;
  if (binding.activationMode === "resident-only") {
    const signal = AbortSignal.any([
      client,
      AbortSignal.timeout(Math.min(waitMs, MAX_OWNER_PROBE_MS)),
    ]);
    return { activation: await observeResident(owner, lane, signal), signal };
  }
  const maxWaiting = limits.maxWaitingPerOwner;
  const busyRetryWaitMs = limits.busyRetryWaitMs;
  let signal = AbortSignal.any([client, AbortSignal.timeout(waitMs)]);
  let activation = await activationFor(
    owner,
    lane,
    binding,
    signal,
    client,
    maxWaiting,
    busyRetryWaitMs !== undefined,
  );
  if (
    busyRetryWaitMs === undefined ||
    "state" in activation ||
    !activation.preSwitchBusy ||
    client.aborted ||
    signal.aborted ||
    lane.parked >= maxWaiting
  ) {
    return { activation, signal };
  }

  lane.parked += 1;
  const parkTimer = AbortSignal.timeout(busyRetryWaitMs);
  const parkedSignal = AbortSignal.any([client, parkTimer]);
  const trace =
    observation === undefined
      ? undefined
      : startParkingObservation(observation, binding, busyRetryWaitMs, activation.ownerAttempt);
  try {
    while (!("state" in activation) && activation.preSwitchBusy) {
      await waitForRetry((activation.retrySeconds ?? 1) * 1_000, parkedSignal);
      if (parkedSignal.aborted) return { activation, signal: client };

      // Waiting never reserves the switch flight or blocks incumbent turns.
      const flight = lane.flight;
      if (
        flight !== undefined &&
        (flight.binding.profile !== binding.profile || flight.waiters.size >= maxWaiting)
      ) {
        continue;
      }
      signal = AbortSignal.any([parkedSignal, AbortSignal.timeout(waitMs)]);
      trace?.retry();
      activation = await activationFor(owner, lane, binding, signal, client, maxWaiting, true);
    }
    return { activation, signal };
  } finally {
    lane.parked -= 1;
    trace?.leave(activation, client, parkTimer);
  }
}

async function parseChat(req: Request, limits: CheckedLimits): Promise<ParsedChat> {
  if (req.signal.aborted) return cancelled;
  const mime = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (mime !== "application/json" && !mime?.endsWith("+json")) {
    return { status: 415, code: "json_chat_required" };
  }
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(limits.bodyReadMs)]);
  const read = await readBody(req, limits.maxBodyBytes, signal);
  if (!("text" in read)) return read;
  const body = chatBody(read.text);
  return body === undefined
    ? { status: 400, code: "invalid_chat_request" }
    : { body, text: read.text };
}

function configuredOwner(
  opts: ManagedProfileDemandGatewayOptions,
  node: string,
): ManagedProfileDemandOwner | undefined {
  try {
    return opts.ownerFor(node);
  } catch {
    return undefined;
  }
}

/** Compose behind the caller's existing private gateway authentication. */
export function createManagedProfileDemandGateway(
  opts: ManagedProfileDemandGatewayOptions,
): (req: Request) => Promise<Response> {
  const bindings = mappedBindings(opts.bindings);
  const lanes = new Map<string, OwnerLane>();
  const limits = checkLimits(opts.limits);
  const observeParking = opts.observeParking;
  const observeSequence =
    opts.sequenceShadow === undefined ? undefined : createFleetSequenceShadow(opts.sequenceShadow);
  let observedRequestId = 0;
  const nextId = (): number => ++observedRequestId;
  const emit = (event: ManagedProfileParkingEvent): void => {
    try {
      observeParking?.(event);
    } catch {
      // Observations never decide whether a request may proceed.
    }
  };
  return async (req: Request): Promise<Response> => {
    if (bindings.size === 0 || req.method !== "POST" || new URL(req.url).pathname !== CHAT_PATH) {
      return await opts.fallback(stripFleetSequenceHeaders(req));
    }
    const observation =
      observeParking === undefined ? undefined : { arrivedAtMs: performance.now(), nextId, emit };
    const read = await parseChat(req, limits);
    if (!("text" in read)) return reject(read);
    const alias = read.body["model"];
    const binding = typeof alias === "string" ? bindings.get(alias) : undefined;
    const request = stripFleetSequenceHeaders(rebuild(req, read.text));
    if (binding === undefined) return await opts.fallback(request);
    if (!requestSupported(req, read.body)) {
      return reject({ status: 400, code: "unsupported_managed_chat" });
    }
    if (req.signal.aborted) return reject(cancelled);
    const owner = configuredOwner(opts, binding.ownerNodeId);
    if (owner === undefined) return reject(unavailable);
    observeSequence?.(req, binding, read.text);
    let lane = lanes.get(binding.ownerNodeId);
    if (lane === undefined) {
      lane = { parked: 0, observeParking: observeParking !== undefined };
      lanes.set(binding.ownerNodeId, lane);
    }
    const { activation, signal } = await activateForRequest(
      owner,
      lane,
      binding,
      request,
      limits,
      observation,
    );
    return await serveActivated(owner, binding, activation, request, signal);
  };
}
