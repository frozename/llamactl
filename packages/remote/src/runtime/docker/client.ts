/**
 * Thin fetch wrapper around the Docker Engine API.
 *
 * Transport: Bun's native `fetch({ unix: '/var/run/docker.sock' })`
 * (https://bun.sh/docs/api/fetch). No `dockerode`, no `docker-modem`
 * — the engine API is a simple REST surface and we only need ~8
 * endpoints; a library would outweigh them.
 *
 * The host portion of the URL is irrelevant when `unix` is set;
 * Docker uses the path + query only. Convention: `http://docker/...`
 * keeps error messages readable.
 *
 * Error mapping: every non-2xx response body is parsed as
 * `{ message: string }` (per swagger — every error uses
 * `ErrorResponse`) and surfaced as a `RuntimeError`. Network
 * failures (ENOENT on socket path, ECONNREFUSED) map to
 * `'backend-unreachable'`.
 *
 * Response reads are bounded (#367): JSON bodies cap at
 * `DOCKER_MAX_RESPONSE_BYTES`, error bodies at
 * `DOCKER_MAX_ERROR_BYTES`, and any single NDJSON line at
 * `DOCKER_MAX_NDJSON_LINE_BYTES`. A local unix socket is trusted for
 * correctness, not for memory safety — a confused daemon or proxy must
 * not be able to grow the control plane without bound.
 *
 * All endpoints in this module cite their swagger operationId. The
 * authoritative source is `moby/moby/api/swagger.yaml` at basePath
 * `/v1.54`.
 */
import { RuntimeError, type RuntimeErrorCode } from "../errors.js";

/**
 * Docker Engine API version we target. Stable across Docker Desktop
 * 4.x and Engine 24.x; older engines fall back transparently.
 */
export const DOCKER_API_VERSION = "v1.54";

/**
 * Default socket path on macOS (Docker Desktop exposes a VM proxy
 * here) and Linux. Operators on Podman can set `DOCKER_HOST` to
 * their podman-machine socket — the Podman REST API is
 * Docker-compatible.
 */
export const DEFAULT_SOCKET_PATH = "/var/run/docker.sock";

/**
 * Maximum successful Docker API response body buffered by the control
 * plane. Part of #367.
 */
export const DOCKER_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * Maximum error response body read for operator-facing context. Part of
 * #367.
 */
export const DOCKER_MAX_ERROR_BYTES = 64 * 1024;

/**
 * Maximum UTF-8 byte length of one NDJSON progress line. Part of #367.
 */
export const DOCKER_MAX_NDJSON_LINE_BYTES = 1024 * 1024;

export interface DockerClientOptions {
  socketPath?: string;
  /** Override fetch — used by tests. Defaults to global `fetch`. */
  fetch?: typeof fetch;
}

export interface DockerClient {
  readonly socketPath: string;
  /**
   * Issue a request against the Engine API. `path` is relative to
   * the version prefix — callers pass `/containers/json`, not
   * `/v1.54/containers/json`.
   */
  request(
    path: string,
    init?: RequestInit & { query?: Record<string, string | number | boolean | undefined> },
  ): Promise<Response>;
}

export function createDockerClient(opts: DockerClientOptions = {}): DockerClient {
  const socketPath = opts.socketPath ?? process.env["DOCKER_SOCKET"] ?? DEFAULT_SOCKET_PATH;
  const fetchImpl = opts.fetch ?? fetch;

  return {
    socketPath,
    async request(path, init = {}): Promise<Response> {
      const { query, ...rest } = init;
      const qs = query ? encodeQuery(query) : "";
      const url = `http://docker/${DOCKER_API_VERSION}${path}${qs}`;
      try {
        // Bun's fetch accepts `unix` to bind HTTP over a unix
        // socket. The TypeScript lib.dom types don't surface it yet,
        // so the cast is load-bearing — don't "clean it up".
        const res = await fetchImpl(url, {
          ...rest,

          unix: socketPath,
        } as RequestInit);
        return res;
      } catch (err) {
        throw wrapTransportError(err, socketPath);
      }
    },
  };
}

function encodeQuery(q: Record<string, string | number | boolean | undefined>): string {
  const entries = Object.entries(q).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return "";
  const sp = new URLSearchParams();
  for (const [k, v] of entries) sp.set(k, String(v));
  return `?${sp.toString()}`;
}

function wrapTransportError(err: unknown, socketPath: string): RuntimeError {
  const msg = err instanceof Error ? err.message : String(err);
  // ENOENT = socket missing entirely (Docker not installed / stopped).
  // ECONNREFUSED = socket present but daemon isn't accepting.
  const code = "backend-unreachable" as const;
  return new RuntimeError(code, `docker daemon unreachable (${msg})`, { socketPath, cause: err });
}

function declaredOverCap(res: Response, maxBytes: number): boolean {
  const declared = res.headers.get("content-length");
  if (declared === null) return false;
  const bytes = Number(declared);
  return Number.isFinite(bytes) && bytes > maxBytes;
}

type CappedText = { kind: "ok"; text: string } | { kind: "too-large" };

/**
 * Read a response body without buffering more than `maxBytes` (#367).
 * Non-truncating callers treat an over-cap body as unusable; truncating
 * callers receive the byte prefix and the remainder is cancelled.
 */
async function readCappedText(
  res: Response,
  maxBytes: number,
  truncate: boolean,
): Promise<CappedText> {
  if (res.body === null) return { kind: "ok", text: "" };

  if (!truncate && declaredOverCap(res, maxBytes)) {
    await res.body.cancel().catch(() => undefined);
    return { kind: "too-large" };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let seen = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!truncate && seen + value.byteLength > maxBytes) {
        return { kind: "too-large" };
      }
      const room = Math.max(0, maxBytes - seen);
      if (truncate && value.byteLength > room) {
        text += decoder.decode(value.subarray(0, room));
        return { kind: "ok", text };
      }
      text += decoder.decode(value, { stream: true });
      seen += value.byteLength;
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { kind: "ok", text };
}

/**
 * Read a JSON body from a Docker response. On non-2xx, surface the
 * `{ message }` field as a `RuntimeError` with the caller-supplied
 * code. Swagger: every error response uses schema `ErrorResponse`
 * with a single `message` string. Successful bodies are capped at
 * `DOCKER_MAX_RESPONSE_BYTES` (#367).
 */
export async function parseJsonOrThrow<T>(
  res: Response,
  errorCode: RuntimeErrorCode,
  context: string,
): Promise<T> {
  if (res.ok) {
    // Some endpoints (204, 304) return empty bodies. Defensive parse.
    const capped = await readCappedText(res, DOCKER_MAX_RESPONSE_BYTES, false);
    if (capped.kind === "too-large") {
      throw new RuntimeError(
        "create-failed",
        `docker response exceeds ${String(DOCKER_MAX_RESPONSE_BYTES)} bytes (${context})`,
      );
    }
    const text = capped.text;
    if (text.length === 0) return undefined as unknown as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new RuntimeError("create-failed", `invalid JSON from docker (${context})`);
    }
  }
  throw await failWith(errorCode, res, context);
}

export async function failWith(
  code: RuntimeErrorCode,
  res: Response,
  context: string,
): Promise<RuntimeError> {
  const capped = await readCappedText(res, DOCKER_MAX_ERROR_BYTES, true).catch(
    (): CappedText => ({ kind: "ok", text: "" }),
  );
  const body = capped.kind === "ok" ? capped.text : "";
  let message = body;
  try {
    const parsed = JSON.parse(body) as { message?: string };
    if (parsed.message) message = parsed.message;
  } catch {
    // body wasn't JSON — keep the raw text
  }
  return new RuntimeError(
    code,
    `${context} failed (HTTP ${String(res.status)}): ${message.slice(0, 300)}`,
  );
}

/**
 * Read a streaming NDJSON response to EOF, returning each decoded
 * line. Used by `POST /images/create` which streams progress as one
 * JSON object per line. Any line carrying `{ error: string }`
 * short-circuits with a `RuntimeError`.
 *
 * One line may not exceed `DOCKER_MAX_NDJSON_LINE_BYTES` UTF-8 bytes;
 * crossing the cap or encountering an error line cancels the remaining
 * stream (#367). `keepLines: false` still validates and parses every
 * line but drops successful progress objects so long pulls do not
 * accumulate an array the caller never uses.
 *
 * Swagger: `POST /images/create` response schema is
 * `ProgressDetail | ImagePullError`, NDJSON framed, content-type
 * `application/json`.
 */
export async function drainNdjson(
  res: Response,
  errorCode: "image-pull-failed" | "create-failed",
  context: string,
  opts: { keepLines?: boolean } = {},
): Promise<Record<string, unknown>[]> {
  if (!res.ok) {
    throw await failWith(errorCode, res, context);
  }
  if (!res.body) return [];
  const keepLines = opts.keepLines ?? true;
  const lines: Record<string, unknown>[] = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let pendingLineBytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pendingLineBytes = accountNdjsonLineBytes(value, pendingLineBytes, errorCode, context);
      buf += decoder.decode(value, { stream: true });
      buf = drainCompleteLines(buf, lines, errorCode, context, keepLines);
    }
    collectTrailingLine(buf, lines, errorCode, context, keepLines);
    return lines;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Count newline-delimited bytes directly on the wire representation.
 * ASCII newline cannot occur inside a multibyte UTF-8 sequence, so this
 * stays accurate even when a character straddles two chunks.
 */
function accountNdjsonLineBytes(
  chunk: Uint8Array,
  pendingLineBytes: number,
  errorCode: "image-pull-failed" | "create-failed",
  context: string,
): number {
  let pending = pendingLineBytes;
  let start = 0;
  for (;;) {
    const newline = chunk.indexOf(0x0a, start);
    if (newline === -1) break;
    pending += newline - start;
    if (pending > DOCKER_MAX_NDJSON_LINE_BYTES) {
      throw ndjsonLineTooLarge(errorCode, context);
    }
    pending = 0;
    start = newline + 1;
  }
  pending += chunk.byteLength - start;
  if (pending > DOCKER_MAX_NDJSON_LINE_BYTES) {
    throw ndjsonLineTooLarge(errorCode, context);
  }
  return pending;
}

function ndjsonLineTooLarge(
  errorCode: "image-pull-failed" | "create-failed",
  context: string,
): RuntimeError {
  return new RuntimeError(
    errorCode,
    `${context}: NDJSON line exceeds ${String(DOCKER_MAX_NDJSON_LINE_BYTES)} bytes`,
  );
}

function parseNdjsonLine(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null; // malformed line — docker occasionally interleaves non-JSON progress
  }
}

/**
 * Consume every complete (newline-terminated) NDJSON line in `buf`,
 * appending decoded objects to `lines` when `keepLines` is true. Any
 * line carrying `{ error: string }` short-circuits with a
 * `RuntimeError`. Returns the unconsumed tail (a partial line awaiting
 * more bytes).
 */
function drainCompleteLines(
  buf: string,
  lines: Record<string, unknown>[],
  errorCode: "image-pull-failed" | "create-failed",
  context: string,
  keepLines: boolean,
): string {
  let rest = buf;
  let newline = rest.indexOf("\n");
  while (newline !== -1) {
    const line = rest.slice(0, newline).trim();
    rest = rest.slice(newline + 1);
    newline = rest.indexOf("\n");
    if (line.length === 0) continue;
    const parsed = parseNdjsonLine(line);
    if (parsed === null) continue;
    if (typeof parsed["error"] === "string") {
      throw new RuntimeError(errorCode, `${context}: ${parsed["error"]}`);
    }
    if (keepLines) lines.push(parsed);
  }
  return rest;
}

/**
 * Decode whatever is left in the buffer after EOF (a final line with
 * no trailing newline). Malformed JSON is ignored, since trailing junk
 * is common. A line carrying `{ error: string }` short-circuits with a
 * `RuntimeError`, the same as a newline-terminated one in
 * `drainCompleteLines`.
 */
function collectTrailingLine(
  buf: string,
  lines: Record<string, unknown>[],
  errorCode: "image-pull-failed" | "create-failed",
  context: string,
  keepLines: boolean,
): void {
  const trailing = buf.trim();
  if (trailing.length === 0) return;
  const parsed = parseNdjsonLine(trailing);
  if (parsed === null) return;
  if (typeof parsed["error"] === "string") {
    throw new RuntimeError(errorCode, `${context}: ${parsed["error"]}`);
  }
  if (keepLines) lines.push(parsed);
}
