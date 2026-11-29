import type { ColdEngineDispatch } from "@llamactl/core/residency/engine-forwarder";

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import type { ColdOwnerAdmission } from "./cold-owner-admission.js";

import { extractBearer, namedBearerFor, type NamedBearerToken } from "../server/auth.js";
import { countedChatKind } from "./counted-chat-shape.js";

export const PEER_COLD_ROUTE = "/_llamactl/peer-cold/v1";
export const PEER_CHAT_ROUTE = "/_llamactl/peer-cold/v2";
const CHAT_PATH = "/v1/chat/completions";
const RECEIPT_TTL_MS = 15_000;
export const PEER_COLD_MAX_BODY_BYTES = 1024 * 1024;
const MAX_PENDING = 32;
const MAX_ACCEPTED = 4096;
const MAX_PENDING_PER_GATEWAY = 8;
const MAX_ACCEPTED_PER_GATEWAY = 256;
const MAX_BUDGET_MS = 300_000;

const revisionDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const resolveSchema = z.strictObject({
  version: z.literal(1),
  requestId: z.uuid(),
  owner: z.string().min(1).max(128),
  model: z.string().min(1).max(512),
  workload: z.string().min(1).max(63),
  artifactRevision: revisionDigest,
  policyRevision: revisionDigest,
  bodyDigest: revisionDigest,
  path: z.literal("/v1/completions"),
  budgetMs: z.number().int().min(1).max(MAX_BUDGET_MS),
});
const resolveChatSchema = resolveSchema.extend({
  version: z.literal(2),
  path: z.literal(CHAT_PATH),
  deploymentEpoch: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  functionTools: z.literal(true).optional(),
});
const executeChatSchema = z.strictObject({
  receipt: z.uuid(),
  path: z.literal(CHAT_PATH),
  body: z.string().min(1).max(PEER_COLD_MAX_BODY_BYTES),
});
const executeSchema = z.strictObject({
  receipt: z.uuid(),
  completion: z.string().min(1).max(PEER_COLD_MAX_BODY_BYTES),
});
const completionSchema = z
  .looseObject({ model: z.string().min(1).max(512) })
  .refine((value) => !Object.hasOwn(value, "x_omlx_request_handle"));

export function peerColdBodyDigest(body: string): string {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

type ResolveInput = z.output<typeof resolveSchema> | z.output<typeof resolveChatSchema>;
type BoundDispatch = NonNullable<ReturnType<ColdOwnerAdmission["bindPeer"]>>;
type Declaration = ColdEngineDispatch["declaration"];

export interface PeerColdCredential extends NamedBearerToken {
  models: readonly string[];
  chatModels?: readonly string[];
  toolChatModels?: readonly string[];
}

interface PeerColdOptions {
  nodeName: string;
  credentials: readonly PeerColdCredential[];
  readDeclarations: () => readonly Declaration[];
  bind: ColdOwnerAdmission["bindPeer"];
  nowMs?: () => number;
}

interface Receipt {
  id: string;
  principal: string;
  fingerprint: string;
  input: ResolveInput;
  dispatch: BoundDispatch | undefined;
  issuedAt: number;
  issuedUntil: number;
  forgetAt: number;
}

function refuse(status: number, code: string): Response {
  return Response.json(
    { error: { type: "peer_cold", code } },
    {
      status,
      headers:
        status === 429
          ? { "cache-control": "no-store", "retry-after": "1" }
          : { "cache-control": "no-store" },
    },
  );
}

export async function readPeerText(
  source: Request | Response,
  limit: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (source.body === null) return undefined;
  signal.throwIfAborted();
  const reader = source.body.getReader();
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return undefined;
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function readPeerBody(req: Request, limit: number): Promise<unknown> {
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(5000)]);
  try {
    const body = await readPeerText(req, limit, signal);
    return body === undefined ? undefined : (JSON.parse(body) as unknown);
  } catch {
    return undefined;
  }
}

class PeerColdReceipts {
  private readonly byId = new Map<string, Receipt>();
  private readonly byRequest = new Map<string, Receipt>();

  prune(now: number): void {
    for (const [id, receipt] of this.byId) {
      if (receipt.forgetAt > now) continue;
      this.byId.delete(id);
      this.byRequest.delete(this.requestKey(receipt.principal, receipt.input.requestId));
    }
  }

  private requestKey(principal: string, requestId: string): string {
    return JSON.stringify([principal, requestId]);
  }

  private capacity(principal: string): boolean {
    if (this.byId.size >= MAX_ACCEPTED) return false;
    let ownRetained = 0;
    let ownPending = 0;
    let pending = 0;
    for (const row of this.byId.values()) {
      if (row.dispatch !== undefined) pending++;
      if (row.principal !== principal) continue;
      ownRetained++;
      if (row.dispatch !== undefined) ownPending++;
    }
    return (
      ownRetained < MAX_ACCEPTED_PER_GATEWAY &&
      ownPending < MAX_PENDING_PER_GATEWAY &&
      pending < MAX_PENDING
    );
  }

  resolve(
    principal: string,
    input: ResolveInput,
    resolveDispatch: () => BoundDispatch | undefined,
    now: number,
  ): Response {
    const key = this.requestKey(principal, input.requestId);
    const fingerprint = JSON.stringify(input);
    const previous = this.byRequest.get(key);
    if (previous !== undefined) {
      return previous.dispatch !== undefined && previous.fingerprint === fingerprint
        ? receiptResponse(previous)
        : refuse(409, "peer_request_already_used");
    }
    if (!this.capacity(principal)) return refuse(429, "peer_receipt_capacity");
    const dispatch = resolveDispatch();
    if (dispatch === undefined) return refuse(503, "peer_declaration_unverified");
    const id = randomUUID();
    const row = {
      id,
      principal,
      fingerprint,
      input,
      dispatch,
      issuedAt: now,
      issuedUntil: now + Math.min(RECEIPT_TTL_MS, input.budgetMs),
      forgetAt: now + Math.min(RECEIPT_TTL_MS, input.budgetMs),
    };
    this.byId.set(id, row);
    this.byRequest.set(key, row);
    return receiptResponse(row);
  }

  consume(
    principal: string,
    id: string,
    model: string,
    digest: string,
    version: ResolveInput["version"],
    functionTools: boolean,
    now: number,
  ): { row: Receipt; dispatch: BoundDispatch } | undefined {
    const row = this.byId.get(id);
    if (
      row?.principal !== principal ||
      row.issuedUntil <= now ||
      row.dispatch === undefined ||
      row.input.model !== model ||
      row.input.version !== version ||
      (row.input.version === 2 && (row.input.functionTools === true) !== functionTools) ||
      row.input.bodyDigest !== digest
    )
      return undefined;
    const dispatch = row.dispatch;
    row.dispatch = undefined;
    row.forgetAt = now + MAX_BUDGET_MS + 60_000;
    return { row, dispatch };
  }
}

function receiptResponse(row: Receipt): Response {
  return Response.json(
    { version: row.input.version, receipt: row.id },
    { headers: { "cache-control": "no-store" } },
  );
}

function resolvePeerDispatch(
  opts: PeerColdOptions,
  input: ResolveInput,
): BoundDispatch | undefined {
  const candidates = opts.readDeclarations().filter((item) => item.id === input.model);
  const [entry] = candidates;
  if (
    candidates.length !== 1 ||
    entry?.workload !== input.workload ||
    entry.ownerNodeId !== input.owner ||
    entry.kind !== "ModelRun"
  )
    return undefined;
  const revision = {
    artifactRevision: input.artifactRevision,
    policyRevision: input.policyRevision,
  };
  if (input.version === 1) return opts.bind(entry, revision);
  const ready = entry.state === "ready";
  if (ready !== (input.deploymentEpoch !== undefined)) return undefined;
  return opts.bind(entry, revision, {
    ...(input.deploymentEpoch === undefined ? {} : { deploymentEpoch: input.deploymentEpoch }),
    ...(input.functionTools === true ? { functionTools: true } : {}),
  });
}

function sendEngine(
  target: string,
  signal: AbortSignal,
  body?: string,
  transport = fetch,
): Promise<Response> {
  return transport(target, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body ?? null,
    signal,
    redirect: "error",
  });
}

function authorizedChatScope(
  credential: PeerColdCredential,
  chat: z.output<typeof resolveChatSchema>,
): boolean {
  return (
    credential.chatModels?.includes(chat.model) === true &&
    (chat.functionTools !== true || credential.toolChatModels?.includes(chat.model) === true)
  );
}

function readAuthorizedResolve(
  input: unknown,
  opts: PeerColdOptions,
  credential: PeerColdCredential,
  version: ResolveInput["version"],
): ResolveInput | Response {
  const parsed = (version === 1 ? resolveSchema : resolveChatSchema).safeParse(input);
  if (!parsed.success) return refuse(400, "peer_request_invalid");
  const { model, owner } = parsed.data;
  if (
    owner !== opts.nodeName ||
    !credential.models.includes(model) ||
    (parsed.data.version === 2 && !authorizedChatScope(credential, parsed.data))
  ) {
    return refuse(403, "peer_model_scope");
  }
  return parsed.data;
}

function readExecution(
  input: unknown,
  version: ResolveInput["version"],
): { receipt: string; model: string; body: string; functionTools: boolean } | Response {
  const parsed = (version === 1 ? executeSchema : executeChatSchema).safeParse(input);
  if (!parsed.success) return refuse(400, "peer_request_invalid");
  const raw = "completion" in parsed.data ? parsed.data.completion : parsed.data.body;
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return refuse(400, "peer_completion_invalid");
  }
  const content = completionSchema.safeParse(body);
  if (!content.success) return refuse(400, "peer_completion_invalid");
  const kind = version === 2 ? countedChatKind(content.data) : undefined;
  if (version === 2 && (kind === undefined || JSON.stringify(body) !== raw)) {
    return refuse(400, "peer_completion_invalid");
  }
  return {
    receipt: parsed.data.receipt,
    model: content.data.model,
    body: raw,
    functionTools: kind === "function-tools",
  };
}

async function executeReceipt(
  req: Request,
  input: unknown,
  principal: string,
  receipts: PeerColdReceipts,
  now: number,
  version: ResolveInput["version"],
): Promise<Response> {
  const parsed = readExecution(input, version);
  if (parsed instanceof Response) return parsed;
  const used = receipts.consume(
    principal,
    parsed.receipt,
    parsed.model,
    peerColdBodyDigest(parsed.body),
    version,
    parsed.functionTools,
    now,
  );
  if (used === undefined) return refuse(409, "peer_receipt_unavailable");
  try {
    const upstream = await used.dispatch({
      path: used.row.input.path,
      deadlineMs: Date.now() + used.row.input.budgetMs - (now - used.row.issuedAt),
      clientSignal: req.signal,
      principal: { service: "peer-cold", scope: principal },
      body: parsed.body,
      send:
        version === 1
          ? (target, signal, body): Promise<Response> => sendEngine(target, signal, body)
          : sendEngine,
    });
    const headers = new Headers({ "cache-control": "no-store" });
    for (const name of ["content-type", "retry-after"]) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return refuse(502, "peer_outcome_unknown");
  }
}

function validChatScope(credential: PeerColdCredential): boolean {
  return (
    credential.chatModels?.some((model) => !credential.models.includes(model)) !== true &&
    credential.toolChatModels?.some((model) => credential.chatModels?.includes(model) !== true) !==
      true
  );
}

function scopedCredentials(
  credentials: readonly PeerColdCredential[],
): Map<string, PeerColdCredential> {
  const out = new Map<string, PeerColdCredential>();
  const hashes = new Set<string>();
  for (const supplied of credentials) {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(supplied.name) ||
      !/^[a-f0-9]{64}$/.test(supplied.tokenHash) ||
      supplied.models.length === 0 ||
      !validChatScope(supplied) ||
      out.has(supplied.name) ||
      hashes.has(supplied.tokenHash)
    ) {
      throw new Error("InvalidPeerColdCredentials");
    }
    hashes.add(supplied.tokenHash);
    out.set(supplied.name, {
      ...supplied,
      models: [...supplied.models],
      ...(supplied.chatModels === undefined ? {} : { chatModels: [...supplied.chatModels] }),
      ...(supplied.toolChatModels === undefined
        ? {}
        : { toolChatModels: [...supplied.toolChatModels] }),
    });
  }
  return out;
}

function peerRoute(
  pathname: string,
): { version: ResolveInput["version"]; resolve: boolean } | undefined {
  for (const [prefix, version] of [
    [PEER_COLD_ROUTE, 1],
    [PEER_CHAT_ROUTE, 2],
  ] as const) {
    if (pathname === `${prefix}/resolve`) return { version, resolve: true };
    if (pathname === `${prefix}/execute`) return { version, resolve: false };
  }
  return undefined;
}

export function createPeerColdHandler(opts: PeerColdOptions): (req: Request) => Promise<Response> {
  const credentials = scopedCredentials(opts.credentials);
  const bindings = [...credentials.values()];
  const receipts = new PeerColdReceipts();
  const nowMs = opts.nowMs ?? ((): number => performance.now());
  let bodyReaders = 0;

  return async (req): Promise<Response> => {
    const url = new URL(req.url);
    const route = peerRoute(url.pathname);
    if (
      url.protocol !== "https:" ||
      url.search !== "" ||
      req.method !== "POST" ||
      route === undefined
    )
      return refuse(404, "peer_protocol_unavailable");
    const principal = namedBearerFor(extractBearer(req), bindings);
    const allowed = principal === null ? undefined : credentials.get(principal);
    if (allowed === undefined) return refuse(401, "peer_credential_required");
    if (bodyReaders >= MAX_PENDING) return refuse(429, "peer_body_capacity");

    bodyReaders++;
    let input: unknown;
    try {
      input = await readPeerBody(req, route.resolve ? 4096 : PEER_COLD_MAX_BODY_BYTES);
    } finally {
      bodyReaders--;
    }
    const now = nowMs();
    receipts.prune(now);
    if (!route.resolve)
      return await executeReceipt(req, input, allowed.name, receipts, now, route.version);
    const parsed = readAuthorizedResolve(input, opts, allowed, route.version);
    return parsed instanceof Response
      ? parsed
      : receipts.resolve(allowed.name, parsed, () => resolvePeerDispatch(opts, parsed), now);
  };
}
