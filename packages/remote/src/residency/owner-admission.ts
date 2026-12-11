import type {
  LocalEngineDemand,
  LocalEngineDispatch,
  LocalEngineForwarder,
  LocalEngineRequest,
} from "@llamactl/core/residency/engine-forwarder";

import {
  type ExecutionAdmissionConfig,
  ExecutionAdmissionSchema,
} from "@llamactl/core/config/agent-config";
import { getResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import {
  modelKeyOf,
  type QueueModelRef,
  type QueueSnapshot,
  type RequestPriority,
} from "@llamactl/core/residency/queue-policy";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";

import type { CountedChatKind } from "./counted-chat-shape.js";
import type { InferenceHolds } from "./inference-holds.js";
import type { OwnerActivity } from "./owner-activity.js";
import type { OwnerProfileCutoff } from "./owner-profile-cutoff.js";

import { bearerFromHeader } from "../server/auth.js";
import { admissionErrorResponse } from "../server/chat-admission.js";
import { cancelLlamaCppStream } from "./llamacpp-stream-cancellation.js";
import { readChatInputTokens } from "./owner-chat-input-tokens.js";
import { boundOwnerRequest, type OwnerRequestBounds } from "./owner-request-bounds.js";
import {
  type AdmissionRequest,
  createRequestAdmission,
  type Release,
  RequestAdmissionError,
  type RequestQueueWait,
  type ReservableRequestAdmission,
} from "./request-admission.js";

/** A missing private binding refuses the dial; undefined keeps the ordinary transport. */
export type SelectOwnerTransport = (
  target: string,
  workload?: string,
) => typeof fetch | null | undefined;

interface ExecutionGroup {
  model: QueueModelRef;
  admission: ReservableRequestAdmission;
  bounds: OwnerRequestBounds;
  cancelDetachedLlamaCppStreams: boolean;
  inferenceHolds?: InferenceHolds;
  activity?: OwnerActivity;
  allowsProfileServing?: (workload: string) => boolean;
  allowsManagedServing?: (workload: string) => boolean;
  selectEngineTransport?: SelectOwnerTransport;
  unconfirmed: AbortController;
  stopping: AbortController;
}

export type OwnerAdmissionSnapshot = Pick<QueueSnapshot, "queued" | "executing" | "queuedBytes"> & {
  group: string;
  fenced: boolean;
  oldestQueuedWaitMs?: number;
};

export interface OwnerPermit {
  send: (send: LocalEngineDispatch["send"], actualBody?: string | null) => Promise<Response>;
  releaseUnused: () => void;
}

export type OwnerReservation =
  | { pending: Promise<OwnerPermit> }
  | { refusal: RequestAdmissionError };

export type OwnerPreflight =
  | { request: Omit<AdmissionRequest, "model" | "requestId">; body: string | undefined }
  | { refusal: RequestAdmissionError };

type CountChatInput = (
  signal: AbortSignal,
  body: string,
  transport?: typeof fetch,
) => Promise<Response>;

export interface OwnerAdmission {
  preflightCold: (
    request: LocalEngineRequest,
    model: string,
    countedChat?: CountedChatKind,
    resident?: boolean,
  ) => OwnerPreflight | undefined;
  forwardCountedChat: (
    dispatch: LocalEngineDispatch,
    count: CountChatInput,
    kind: CountedChatKind,
    demandAlreadyAccepted?: boolean,
  ) => Promise<Response>;
  acquire: (request: LocalEngineRequest) => OwnerReservation | undefined;
  checkWorkerSubmit?: (request: LocalEngineDemand | undefined) => RequestAdmissionError | undefined;
  acquireAcceptedWorkerStream: (request: LocalEngineRequest) => OwnerReservation | undefined;
  forward: LocalEngineForwarder;
  stop: () => void;
  isQuiescent: () => boolean;
  snapshot: () => OwnerAdmissionSnapshot[];
}

function loopbackPort(target: string): number | undefined {
  const { hostname, port, protocol } = new URL(target);
  if (protocol !== "http:") return undefined;
  const loopback =
    hostname === "localhost" ||
    hostname === "[::1]" ||
    (isIP(hostname) === 4 && hostname.startsWith("127."));
  return loopback ? Number(port || "80") : undefined;
}

function principalOf(principal: LocalEngineDispatch["principal"], noAuth: boolean): string {
  if ("scope" in principal) return JSON.stringify(["rpc", principal.service, principal.scope]);
  const bearer = noAuth ? null : bearerFromHeader(principal.bearer);
  return bearer === null ? "local" : "http:" + createHash("sha256").update(bearer).digest("hex");
}

function fencedResponse(): Response {
  return Response.json(
    {
      error: {
        type: "model_unavailable",
        code: "execution_group_fenced",
        message:
          "Engine completion could not be confirmed. Verify group engines are idle before restarting admission.",
      },
    },
    { status: 503 },
  );
}

function unconfiguredTarget(): Response {
  return Response.json(
    { error: { type: "model_unavailable", code: "managed_execution_target_unconfigured" } },
    { status: 503 },
  );
}

function fence(group: ExecutionGroup): void {
  group.unconfirmed.abort();
}

type CancelEngineBody = (closeBody: () => Promise<void>) => Promise<boolean | undefined>;

/** A disconnected client must not make a still-running engine slot available. */
function bindEngineBody(
  response: Response,
  dispatch: LocalEngineDispatch,
  hard: AbortSignal,
  finish: (confirmed: boolean) => void,
  cancelEngine?: CancelEngineBody,
): Response {
  if (response.body === null) {
    finish(!hard.aborted);
    return response;
  }
  const reader = response.body.getReader();
  const client = dispatch.clientSignal;
  let detached = false;
  let receivedOutput = false;
  let aborting = false;
  let settled = false;
  let reading = Promise.resolve();
  let output: ReadableStreamDefaultController<Uint8Array>;

  const settle = (confirmed: boolean): void => {
    if (settled) return;
    settled = true;
    client.removeEventListener("abort", clientAbort);
    hard.removeEventListener("abort", engineAbort);
    finish(confirmed);
  };
  const read = async (): Promise<void> => {
    try {
      const chunk = await reader.read();
      if (settled || aborting) return;
      if (chunk.done) {
        settle(!hard.aborted);
        if (!detached) output.close();
      } else if (!detached) {
        receivedOutput ||= chunk.value.byteLength > 0;
        output.enqueue(chunk.value);
      }
    } catch (error) {
      if (settled || aborting) return;
      settle(false);
      if (!detached) output.error(error);
    }
  };
  const drain = (): void => {
    void reading.then(async () => {
      while (!settled) await read();
    });
  };
  const detach = (): void => {
    if (detached || settled) return;
    detached = true;
    if (cancelEngine === undefined || !receivedOutput) {
      drain();
      return;
    }
    aborting = true;
    void cancelEngine(() => reader.cancel()).then(
      (confirmed) => {
        if (confirmed !== undefined) {
          settle(confirmed);
          return;
        }
        aborting = false;
        drain();
      },
      () => {
        settle(false);
      },
    );
  };
  const clientAbort = (): void => {
    if (detached || settled) return;
    output.error(client.reason);
    detach();
  };
  const engineAbort = (): void => {
    if (!detached) output.error(hard.reason);
    settle(false);
    void reader.cancel().catch(() => undefined);
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller): void {
      output = controller;
    },
    pull(): Promise<void> {
      reading = read();
      return reading;
    },
    cancel: detach,
  });

  hard.addEventListener("abort", engineAbort, { once: true });
  client.addEventListener("abort", clientAbort, { once: true });
  if (client.aborted) clientAbort();
  if (hard.aborted) engineAbort();
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function hardSignal(group: ExecutionGroup, dispatch: LocalEngineRequest): AbortSignal {
  const left = Math.min(2_147_483_647, Math.max(0, dispatch.deadlineMs - Date.now()));
  return AbortSignal.any([
    AbortSignal.timeout(left),
    group.stopping.signal,
    ...(dispatch.engineSignal === undefined ? [] : [dispatch.engineSignal]),
  ]);
}

function beforeDialRefusal(
  dispatch: LocalEngineDispatch,
  hard: AbortSignal,
  group: ExecutionGroup,
): Response | undefined {
  if (dispatch.clientSignal.aborted) return new Response(null, { status: 499 });
  if (Date.now() >= dispatch.deadlineMs) {
    return admissionErrorResponse(
      new RequestAdmissionError("DeadlineExceeded", null, "engine-dispatch"),
    );
  }
  if (hard.aborted || group.unconfirmed.signal.aborted) return fencedResponse();
  const allowsServing = group.allowsManagedServing;
  if (
    allowsServing !== undefined &&
    (dispatch.workload === undefined || !allowsServing(dispatch.workload))
  ) {
    return Response.json(
      { error: { type: "model_unavailable", code: "managed_residency_unverified" } },
      { status: 503 },
    );
  }
  if (
    dispatch.stillOwnsTarget?.() === false ||
    (dispatch.workload !== undefined && group.allowsProfileServing?.(dispatch.workload) === false)
  ) {
    return Response.json(
      { error: { type: "model_unavailable", code: "execution_target_changed" } },
      { status: 503 },
    );
  }
  return undefined;
}

function validateDial(
  group: ExecutionGroup,
  dispatch: LocalEngineDispatch,
  signal: AbortSignal,
  onRefused: () => void,
): Response | undefined {
  let refusal: Response | undefined;
  try {
    refusal = beforeDialRefusal(dispatch, signal, group);
  } catch (error) {
    onRefused();
    throw error;
  }
  if (refusal !== undefined) onRefused();
  return refusal;
}

function selectOwnerDial(
  group: ExecutionGroup,
  dispatch: LocalEngineDispatch,
  engineSignal: AbortSignal,
  hasDurableHold: boolean,
  onRefused: () => void,
): typeof fetch | Response | undefined {
  let transport: typeof fetch | null | undefined;
  try {
    transport = group.selectEngineTransport?.(dispatch.target, dispatch.workload);
  } catch {
    transport = null;
  }
  if (hasDurableHold || group.selectEngineTransport !== undefined) {
    // Journal and binding reads can outlast the deadline or an ownership change.
    const afterSelection = validateDial(group, dispatch, engineSignal, onRefused);
    if (afterSelection !== undefined) return afterSelection;
  }
  if (transport === null) {
    onRefused();
    return Response.json(
      { error: { type: "model_unavailable", code: "managed_engine_transport_unverified" } },
      { status: 503 },
    );
  }
  return transport;
}

async function forwardEngineResponse(
  dispatch: LocalEngineDispatch,
  hard: AbortSignal,
  finish: (confirmed: boolean) => void,
  transport: typeof fetch | undefined,
  body: string | undefined,
  cancelDetachedStream: boolean,
): Promise<Response> {
  const peerChat =
    body !== undefined &&
    dispatch.pretokenizedCompletion === true &&
    "scope" in dispatch.principal &&
    dispatch.principal.service === "peer-cold";
  const abort =
    peerChat || (cancelDetachedStream && dispatch.pretokenizedCompletion === true)
      ? new AbortController()
      : undefined;
  const signal = abort === undefined ? hard : AbortSignal.any([hard, abort.signal]);
  const response = await dispatch.send(signal, body, transport);
  const isEventStream =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
    "text/event-stream";
  const cancel: CancelEngineBody | undefined =
    abort !== undefined && response.ok && isEventStream
      ? async (closeBody): Promise<boolean | undefined> =>
          await cancelLlamaCppStream(
            dispatch,
            hard,
            async (): Promise<void> => {
              abort.abort();
              await closeBody().catch(() => undefined);
            },
            transport,
            !peerChat,
          )
      : undefined;
  return bindEngineBody(response, dispatch, hard, finish, cancel);
}

async function forwardGranted(
  group: ExecutionGroup,
  dispatch: LocalEngineDispatch,
  hard: AbortSignal,
  release: Release,
  countedChat?: {
    count: CountChatInput;
    body: string;
    completionTokens: number;
    maxContextTokens: number;
  },
): Promise<Response> {
  const client = dispatch.clientSignal;
  const refusal = validateDial(group, dispatch, hard, release);
  if (refusal !== undefined) return refusal;
  const acquired =
    dispatch.workload === undefined
      ? undefined
      : getResidencyLeaseRegistry()?.acquire(dispatch.workload);
  if (acquired?.ok === false) {
    release();
    return Response.json(
      { error: { type: acquired.reason === "Draining" ? "model_draining" : "model_not_loaded" } },
      { status: 503 },
    );
  }
  const lease = acquired?.lease;
  const hold = lease === undefined ? undefined : group.inferenceHolds?.begin(lease.workload);
  if ((countedChat !== undefined || group.inferenceHolds !== undefined) && hold === undefined) {
    lease?.release();
    release();
    return Response.json(
      { error: { type: "model_unavailable", code: "residency_hold_unavailable" } },
      { status: 503 },
    );
  }
  const engineSignal = lease === undefined ? hard : AbortSignal.any([hard, lease.signal]);
  const complete = (confirmed: boolean): void => {
    // Lifecycle drains must keep seeing the lease when only transport
    // cancellation has settled.
    if (confirmed && (hold?.confirmCompletion() ?? true)) lease?.release();
    else fence(group);
    release();
  };
  const transport = selectOwnerDial(group, dispatch, engineSignal, hold !== undefined, () => {
    complete(true);
  });
  if (transport instanceof Response) return transport;

  // Once the dial starts, the HTTP connection stays alive until terminal
  // output or its engine deadline. The caller can leave immediately.
  const { promise: cancelled, resolve } = Promise.withResolvers<Response>();
  const clientAbort = (): void => {
    resolve(new Response(null, { status: 499 }));
  };
  client.addEventListener("abort", clientAbort, { once: true });

  const work = (async (): Promise<Response> => {
    try {
      if (countedChat !== undefined) {
        const result = await countedChat.count(engineSignal, countedChat.body, transport);
        const inputTokens = await readChatInputTokens(result);
        const changed = beforeDialRefusal(dispatch, engineSignal, group);
        const issue =
          inputTokens === undefined
            ? "ContextUnverified"
            : inputTokens > countedChat.maxContextTokens - countedChat.completionTokens
              ? "ContextLimitExceeded"
              : undefined;
        const refusal =
          changed ??
          (issue === undefined
            ? undefined
            : admissionErrorResponse(new RequestAdmissionError(issue, null, "engine-chat-count")));
        if (refusal !== undefined) {
          complete(!engineSignal.aborted);
          return refusal;
        }
      }
      return await forwardEngineResponse(
        dispatch,
        engineSignal,
        complete,
        transport,
        countedChat?.body,
        hold !== undefined && group.cancelDetachedLlamaCppStreams,
      );
    } catch {
      complete(false);
      return fencedResponse();
    } finally {
      client.removeEventListener("abort", clientAbort);
    }
  })();
  return await Promise.race([work, cancelled]);
}

class EngineGroupFencedError extends RequestAdmissionError {
  constructor() {
    super("LoadFailed", null, "engine dispatch unconfirmed");
  }
}

class ManagedExecutionTargetError extends RequestAdmissionError {
  constructor() {
    super("LoadFailed", null, "managed-execution-target");
  }
}

function permitFor(
  group: ExecutionGroup,
  request: LocalEngineRequest,
  release: Release,
  checkedBody: string | undefined,
  countedChat?: Parameters<typeof forwardGranted>[4],
): OwnerPermit {
  let unused = true;
  return {
    send: async (send, actualBody): Promise<Response> => {
      if (!unused) return new Response(null, { status: 409 });
      unused = false;
      const body =
        actualBody === undefined
          ? checkedBody
          : boundOwnerRequest({ ...request, body: actualBody }, group.bounds);
      if (typeof body === "object" && "code" in body) {
        release();
        return admissionErrorResponse(
          new RequestAdmissionError(body.code, null, "engine-dispatch"),
        );
      }
      const bounded = typeof body === "object" ? body.body : body;
      return await forwardGranted(
        group,
        {
          ...request,
          send: (signal, countedBody, transport) => send(signal, countedBody ?? bounded, transport),
        },
        hardSignal(group, request),
        release,
        countedChat,
      );
    },
    releaseUnused: (): void => {
      if (!unused) return;
      unused = false;
      release();
    },
  };
}

function preflightMatched(
  group: ExecutionGroup,
  priority: RequestPriority,
  request: LocalEngineRequest,
  noAuth: boolean,
  expectedModel?: string,
  countedChat?: CountedChatKind,
): OwnerPreflight {
  const id = "owner-preflight";
  if (group.unconfirmed.signal.aborted) return { refusal: new EngineGroupFencedError() };
  if (group.stopping.signal.aborted)
    return { refusal: new RequestAdmissionError("LoadFailed", null, id) };
  if (request.clientSignal.aborted)
    return { refusal: new RequestAdmissionError("Aborted", null, id) };
  if (request.deadlineMs <= Date.now())
    return { refusal: new RequestAdmissionError("DeadlineExceeded", null, id) };
  const bounded = boundOwnerRequest(request, group.bounds, expectedModel, countedChat);
  if ("code" in bounded) return { refusal: new RequestAdmissionError(bounded.code, null, id) };
  if (group.activity?.allowDemand() === false)
    return { refusal: new RequestAdmissionError("LoadFailed", 1_000, "owner-activity-paused") };
  return {
    body: bounded.body,
    request: {
      principal: principalOf(request.principal, noAuth),
      priority,
      bytes: bounded.bytes,
      promptTokens: bounded.promptTokens,
      maxCompletionTokens: bounded.completionTokens,
    },
  };
}

function acquireMatched(
  group: ExecutionGroup,
  priority: RequestPriority,
  request: LocalEngineRequest,
  noAuth: boolean,
  count?: { execute: CountChatInput; kind: CountedChatKind },
  checkCutoff?: (request: LocalEngineRequest) => RequestAdmissionError | undefined,
): OwnerReservation {
  const preflight = preflightMatched(group, priority, request, noAuth, undefined, count?.kind);
  if ("refusal" in preflight) return preflight;
  const context = group.bounds.maxContextTokens;
  if (count !== undefined && (context === undefined || preflight.body === undefined)) {
    return { refusal: new RequestAdmissionError("ContextUnverified", null, "engine-chat-count") };
  }
  const countedChat =
    count !== undefined && context !== undefined && preflight.body !== undefined
      ? {
          count: count.execute,
          body: preflight.body,
          completionTokens: preflight.request.maxCompletionTokens,
          maxContextTokens: context,
        }
      : undefined;
  const cutoff = checkCutoff?.(request);
  if (cutoff !== undefined) return { refusal: cutoff };
  const signal = AbortSignal.any([
    request.clientSignal,
    group.stopping.signal,
    group.unconfirmed.signal,
    ...(request.engineSignal === undefined ? [] : [request.engineSignal]),
  ]);
  const reservation = group.admission.reserve(
    { ...preflight.request, requestId: randomUUID(), model: group.model },
    { signal, deadlineMs: request.deadlineMs },
  );
  if ("refusal" in reservation) return reservation;
  return {
    pending: reservation.pending.then(
      (release) => permitFor(group, request, release, preflight.body, countedChat),
      (error: unknown) => {
        if (group.unconfirmed.signal.aborted) throw new EngineGroupFencedError();
        throw error;
      },
    ),
  };
}

async function forwardWithPermit(
  pending: Promise<OwnerPermit>,
  dispatch: LocalEngineDispatch,
): Promise<Response> {
  try {
    const permit = await pending;
    return await permit.send(dispatch.send);
  } catch (error) {
    return error instanceof EngineGroupFencedError
      ? fencedResponse()
      : admissionErrorResponse(error);
  }
}

function groupQuiescent(group: ExecutionGroup): boolean {
  if (group.unconfirmed.signal.aborted || group.stopping.signal.aborted) return false;
  const { queued, executing } = group.admission.snapshot();
  return queued === 0 && executing === 0;
}

function forwardReservation(
  ticket: OwnerReservation | undefined,
  dispatch: LocalEngineDispatch,
): Promise<Response> | undefined {
  if (ticket === undefined) return undefined;
  if (!("refusal" in ticket)) return forwardWithPermit(ticket.pending, dispatch);
  const { refusal } = ticket;
  if (refusal instanceof ManagedExecutionTargetError) return Promise.resolve(unconfiguredTarget());
  return Promise.resolve(
    refusal instanceof EngineGroupFencedError ? fencedResponse() : admissionErrorResponse(refusal),
  );
}

function preflightBoundedColdGroup(
  match: { group: ExecutionGroup; priority: RequestPriority } | undefined,
  request: LocalEngineRequest,
  model: string,
  noAuth: boolean,
  countedChat: CountedChatKind | undefined,
): OwnerPreflight | undefined {
  if (match === undefined) return undefined;
  const { maxCompletionTokens, maxContextTokens } = match.group.bounds;
  if (maxCompletionTokens === undefined || maxContextTokens === undefined) {
    return { refusal: new RequestAdmissionError("ContextUnverified", null, "cold-owner") };
  }
  return preflightMatched(match.group, match.priority, request, noAuth, model, countedChat);
}

interface OwnerAdmissionOptions {
  noAuth?: boolean;
  inferenceHolds?: InferenceHolds;
  activity?: OwnerActivity;
  profileCutoff?: OwnerProfileCutoff;
  allowsProfileServing?: (workload: string) => boolean;
  allowsManagedServing?: (workload: string) => boolean;
  selectEngineTransport?: SelectOwnerTransport;
  observeWait?: (group: string, sample: RequestQueueWait) => void;
}

type ExecutionTarget = { group: ExecutionGroup; priority: RequestPriority };

function createExecutionGroups(
  config: ExecutionAdmissionConfig,
  options: OwnerAdmissionOptions,
): { groups: ExecutionGroup[]; targets: Map<number, ExecutionTarget> } {
  const observeWait = options.observeWait;
  const targets = new Map<number, ExecutionTarget>();
  const groups = ExecutionAdmissionSchema.parse(config).map((spec): ExecutionGroup => {
    const model = { name: spec.name, revision: "owner-execution" };
    const group: ExecutionGroup = {
      model,
      bounds: spec,
      cancelDetachedLlamaCppStreams: spec.cancelDetachedLlamaCppStreams === true,
      ...(options.inferenceHolds === undefined ? {} : { inferenceHolds: options.inferenceHolds }),
      ...(options.activity === undefined ? {} : { activity: options.activity }),
      ...(options.allowsProfileServing === undefined
        ? {}
        : { allowsProfileServing: options.allowsProfileServing }),
      ...(options.allowsManagedServing === undefined
        ? {}
        : { allowsManagedServing: options.allowsManagedServing }),
      ...(options.selectEngineTransport === undefined
        ? {}
        : { selectEngineTransport: options.selectEngineTransport }),
      unconfirmed: new AbortController(),
      stopping: new AbortController(),
      admission: createRequestAdmission({
        ...(observeWait === undefined
          ? {}
          : {
              observeWait: (sample: RequestQueueWait): void => {
                observeWait(spec.name, sample);
              },
            }),
        exclusiveBackground: true,
        resident: [modelKeyOf(model)],
        load: () => Promise.reject(new Error("owner execution groups contain resident targets")),
        limits: {
          maxExecutions: spec.foregroundConcurrency,
          maxQueued: spec.maxQueued,
          maxQueuedBytes: spec.maxQueuedBytes,
          maxQueueWaitMs: spec.maxQueueWaitMs,
          maxPerPrincipal: spec.maxPerPrincipal,
          starvationBoundMs: spec.starvationBoundMs,
          maxContextTokens: spec.maxContextTokens ?? Number.MAX_SAFE_INTEGER,
          retryAfterMs: 1_000,
        },
      }),
    };
    for (const port of spec.foregroundPorts) targets.set(port, { group, priority: "interactive" });
    for (const port of spec.backgroundPorts) targets.set(port, { group, priority: "background" });
    return group;
  });

  return { groups, targets };
}

export function createOwnerAdmission(
  config: ExecutionAdmissionConfig,
  options: OwnerAdmissionOptions = {},
): OwnerAdmission {
  const { groups, targets } = createExecutionGroups(config, options);
  const matchTarget = (
    target: string,
  ): { group: ExecutionGroup; priority: RequestPriority } | undefined => {
    const port = loopbackPort(target);
    return port === undefined ? undefined : targets.get(port);
  };
  const isQuiescent = (): boolean => groups.length > 0 && groups.every(groupQuiescent);
  const { profileCutoff } = options;
  const checkWarm = (request: LocalEngineDemand | undefined): RequestAdmissionError | undefined => {
    if (options.activity?.allowDemand() === false) {
      return new RequestAdmissionError("QueueFull", 1000, "owner-profile-cutoff");
    }
    return profileCutoff?.checkDemand(
      request === undefined || matchTarget(request.target) === undefined ? undefined : request,
    );
  };
  const acquire = (
    request: LocalEngineRequest,
    count?: { execute: CountChatInput; kind: CountedChatKind },
    demandAlreadyAccepted = false,
  ): OwnerReservation | undefined => {
    const match = matchTarget(request.target);
    if (match !== undefined) {
      return acquireMatched(
        match.group,
        match.priority,
        request,
        options.noAuth === true,
        count,
        demandAlreadyAccepted || profileCutoff === undefined ? undefined : checkWarm,
      );
    }
    return options.inferenceHolds === undefined && options.selectEngineTransport === undefined
      ? undefined
      : { refusal: new ManagedExecutionTargetError() };
  };
  return {
    acquire,
    ...(profileCutoff === undefined ? {} : { checkWorkerSubmit: checkWarm }),
    acquireAcceptedWorkerStream: (request) => acquire(request, undefined, true),
    preflightCold: (request, model, countedChat, resident): OwnerPreflight | undefined => {
      const result = preflightBoundedColdGroup(
        matchTarget(request.target),
        request,
        model,
        options.noAuth === true,
        countedChat,
      );
      if (result !== undefined && !("refusal" in result)) {
        const refusal = profileCutoff?.checkDemand(resident === true ? request : undefined);
        if (refusal !== undefined) return { refusal };
      }
      return result;
    },
    forwardCountedChat: (dispatch, execute, kind, demandAlreadyAccepted) =>
      forwardReservation(acquire(dispatch, { execute, kind }, demandAlreadyAccepted), dispatch) ??
      Promise.resolve(unconfiguredTarget()),
    forward: Object.assign(
      (dispatch: LocalEngineDispatch): Promise<Response> | undefined =>
        forwardReservation(acquire(dispatch), dispatch),
      profileCutoff === undefined
        ? {}
        : {
            checkDemand(request: LocalEngineDemand): Response | undefined {
              const refusal = checkWarm(request);
              return refusal === undefined ? undefined : admissionErrorResponse(refusal);
            },
            forwardAccepted(dispatch: LocalEngineDispatch): Promise<Response> | undefined {
              return forwardReservation(acquire(dispatch, undefined, true), dispatch);
            },
          },
    ),
    stop: (): void => {
      for (const group of groups) group.stopping.abort();
    },
    isQuiescent,
    snapshot: (): OwnerAdmissionSnapshot[] =>
      groups.map(({ admission, model, unconfirmed }) => {
        const { queued, queuedBytes, executing } = admission.snapshot();
        const oldestQueuedWaitMs = admission.oldestQueuedWaitMs();
        return {
          group: model.name,
          queued,
          queuedBytes,
          executing,
          fenced: unconfirmed.signal.aborted,
          ...(oldestQueuedWaitMs === null ? {} : { oldestQueuedWaitMs }),
        };
      }),
  };
}
