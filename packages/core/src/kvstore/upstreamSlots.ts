const SLOT_REQUEST_TIMEOUT_MS = 10_000;
const SUPPORTS_REQUEST_HANDLE_TTL_MS = 60_000;

/**
 * Slot save/restore replies and the /props and /v1/slots/capabilities probes are
 * small JSON. An engine-sized body means something is wrong upstream, and a
 * control-only agent must never buffer it.
 */
export const SLOT_RESPONSE_MAX_BODY_BYTES = 1024 * 1024;

export interface SlotClient {
  save(slotId: number, filename: string, opts?: SlotActionOpts): Promise<SlotSaveResult>;
  restore(slotId: number, filename: string, opts?: SlotActionOpts): Promise<SlotRestoreResult>;
  supportsSlots(): Promise<boolean>;
  supportsRequestHandle(): Promise<boolean>;
  supportsSaveHandle(): Promise<boolean>;
}

/**
 * Extra fields some engines require in the slot save/restore payload. oMLX's
 * `POST /slots/{id}` rejects payloads without `model` (HTTP 400 "Missing model");
 * llama-server reads only `filename` and ignores the rest.
 */
export interface SlotActionOpts {
  model?: string;
}

export type SlotSaveResult =
  | { ok: true; tokensSaved: number }
  | {
      ok: false;
      reason: "http_error" | "network" | "invalid_response";
      status?: number;
      error: Error;
    };

export type SlotRestoreResult =
  | { ok: true; tokensRestored: number; restore_epoch: string | null }
  | {
      ok: false;
      reason: "http_error" | "network" | "invalid_response" | "not_found";
      status?: number;
      error: Error;
    };

type Outcome<T> = { ok: true; value: T } | { ok: false; error: Error };

type PropsResult = { ok: true; value: unknown } | { ok: false; reachable: boolean };

type JsonBody = { ok: true; value: unknown } | { ok: false; error: Error };

export class UpstreamSlotClient implements SlotClient {
  private readonly baseUrl: URL;
  private readonly engine: "llamacpp" | "omlx" | undefined;
  private supportsSlotsProbe: Promise<boolean> | null = null;
  private _supportsRequestHandleCache: { value: boolean; expiresAt: number } | null = null;
  private _supportsSaveHandleCache: { value: boolean; expiresAt: number } | null = null;
  private readonly supportsRequestHandleTtlMs: number;

  constructor(
    baseUrl: string,
    opts?: {
      fetch?: typeof fetch;
      supportsRequestHandleTtlMs?: number;
      engine?: "llamacpp" | "omlx";
    },
  ) {
    this.baseUrl = new URL(baseUrl);
    this.engine = opts?.engine;
    this.supportsRequestHandleTtlMs =
      opts?.supportsRequestHandleTtlMs ?? SUPPORTS_REQUEST_HANDLE_TTL_MS;
  }

  async save(slotId: number, filename: string, opts?: SlotActionOpts): Promise<SlotSaveResult> {
    const result = await this.requestSlotAction(slotId, "save", filename, opts, (response) =>
      this.interpretSave(response),
    );
    if (!result.ok) {
      this.invalidateCapabilityCache();
      return { ok: false, reason: "network", error: result.error };
    }
    return result.value;
  }

  async restore(
    slotId: number,
    filename: string,
    opts?: SlotActionOpts,
  ): Promise<SlotRestoreResult> {
    const result = await this.requestSlotAction(slotId, "restore", filename, opts, (response) =>
      this.interpretRestore(response),
    );
    if (!result.ok) {
      this.invalidateCapabilityCache();
      return { ok: false, reason: "network", error: result.error };
    }
    return result.value;
  }

  supportsSlots(): Promise<boolean> {
    this.supportsSlotsProbe ??= this.probeSupportsSlots();
    return this.supportsSlotsProbe;
  }

  supportsRequestHandle(): Promise<boolean> {
    const cache = this._supportsRequestHandleCache;
    if (cache && Date.now() < cache.expiresAt) {
      return Promise.resolve(cache.value);
    }
    return this.probeSupportsRequestHandle();
  }

  supportsSaveHandle(): Promise<boolean> {
    const cache = this._supportsSaveHandleCache;
    if (cache && Date.now() < cache.expiresAt) {
      return Promise.resolve(cache.value);
    }
    return this.probeSupportsSaveHandle();
  }

  invalidateCapabilityCache(): void {
    this._supportsRequestHandleCache = null;
    this._supportsSaveHandleCache = null;
    this.supportsSlotsProbe = null;
  }

  private async interpretSave(response: Response): Promise<SlotSaveResult> {
    if (!response.ok) {
      releaseUnreadBody(response);
      return {
        ok: false,
        reason: "http_error",
        status: response.status,
        error: new Error(`slot save failed with HTTP ${String(response.status)}`),
      };
    }
    const body = await parseJsonBody(response);
    if (!body.ok) return { ok: false, reason: "invalid_response", error: body.error };
    const tokensSaved = readNumberField(body.value, "n_saved");
    if (tokensSaved === null) {
      return {
        ok: false,
        reason: "invalid_response",
        error: new Error("slot save response missing numeric n_saved"),
      };
    }
    return { ok: true, tokensSaved };
  }

  private async interpretRestore(response: Response): Promise<SlotRestoreResult> {
    if (!response.ok) {
      releaseUnreadBody(response);
      if (response.status === 404) {
        return {
          ok: false,
          reason: "not_found",
          status: 404,
          error: new Error("slot restore target not found"),
        };
      }
      return {
        ok: false,
        reason: "http_error",
        status: response.status,
        error: new Error(`slot restore failed with HTTP ${String(response.status)}`),
      };
    }
    const body = await parseJsonBody(response);
    if (!body.ok) return { ok: false, reason: "invalid_response", error: body.error };
    const tokensRestored =
      readNumberField(body.value, "n_restored") ?? readNumberField(body.value, "n_saved");
    if (tokensRestored === null) {
      return {
        ok: false,
        reason: "invalid_response",
        error: new Error("slot restore response missing numeric n_restored"),
      };
    }
    return {
      ok: true,
      tokensRestored,
      restore_epoch: readStringField(body.value, "restore_epoch"),
    };
  }

  private async requestSlotAction<T>(
    slotId: number,
    action: "save" | "restore",
    filename: string,
    opts: SlotActionOpts | undefined,
    handle: (response: Response) => Promise<T>,
  ): Promise<Outcome<T>> {
    const url = new URL(`/slots/${String(slotId)}`, this.baseUrl);
    url.searchParams.set("action", action);
    const payload: Record<string, unknown> = { filename };
    if (opts?.model !== undefined) payload["model"] = opts.model;
    return await this.fetchWithTimeout(url, "POST", handle, JSON.stringify(payload));
  }

  private async probeSupportsSlots(): Promise<boolean> {
    const parsed = await this.fetchProps();
    return parsed.ok && typeof parsed.value === "object" && parsed.value !== null;
  }

  private async probeSupportsRequestHandle(): Promise<boolean> {
    const parsed = await this.fetchProps();
    if (!parsed.ok && !parsed.reachable) {
      // Transient (server unreachable): do not cache, so the next request
      // re-probes once the server is back rather than staying dark for the TTL.
      return false;
    }
    const value = parsed.ok && hasRequestHandleCapability(parsed.value);
    this._supportsRequestHandleCache = {
      value,
      expiresAt: Date.now() + this.supportsRequestHandleTtlMs,
    };
    return value;
  }

  private async probeSupportsSaveHandle(): Promise<boolean> {
    const parsed = await this.fetchProps();
    if (!parsed.ok && !parsed.reachable) {
      // Transient (server unreachable): do not cache; re-probe next request.
      return false;
    }
    const value = parsed.ok && hasSaveHandleCapability(parsed.value);
    this._supportsSaveHandleCache = {
      value,
      expiresAt: Date.now() + this.supportsRequestHandleTtlMs,
    };
    return value;
  }

  private async fetchProps(): Promise<PropsResult> {
    // llama-server advertises slot capabilities at /props; oMLX at /v1/slots/capabilities.
    const path = this.engine === "omlx" ? "/v1/slots/capabilities" : "/props";
    const url = new URL(path, this.baseUrl);
    const result = await this.fetchWithTimeout<PropsResult>(url, "GET", async (response) => {
      if (!response.ok) {
        releaseUnreadBody(response);
        return { ok: false, reachable: true };
      }
      const parsed = await parseJsonBody(response);
      if (!parsed.ok) return { ok: false, reachable: true };
      return { ok: true, value: parsed.value };
    });
    // Distinguish "server responded but lacks the capability" (reachable -> cacheable)
    // from "could not reach the server" (transient -> not cacheable).
    if (!result.ok) return { ok: false, reachable: false };
    return result.value;
  }

  private async fetchWithTimeout<T>(
    url: URL,
    method: "GET" | "POST",
    handle: (response: Response) => Promise<T>,
    requestBody?: string,
  ): Promise<Outcome<T>> {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, SLOT_REQUEST_TIMEOUT_MS);
    try {
      const init: RequestInit = { method, signal: controller.signal };
      if (requestBody !== undefined) {
        init.body = requestBody;
        init.headers = { "content-type": "application/json" };
      }
      // The deadline covers the body read too: `handle` parses under the same
      // signal, so a stalled body aborts instead of hanging the agent forever.
      const response = await fetch(url, init);
      return { ok: true, value: await handle(response) };
    } catch (error: unknown) {
      return { ok: false, error: toError(error) };
    } finally {
      clearTimeout(timeout);
    }
  }
}

async function parseJsonBody(response: Response): Promise<JsonBody> {
  try {
    const text = await readBody(response);
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error: unknown) {
    return { ok: false, error: toError(error) };
  }
}

async function readBody(response: Response): Promise<string> {
  const declared = declaredBodyLength(response);
  if (declared !== null && declared > SLOT_RESPONSE_MAX_BODY_BYTES) {
    releaseUnreadBody(response);
    throw capError();
  }
  const body = response.body;
  if (!body) throw new Error("slot response has no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  let cancelled = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > SLOT_RESPONSE_MAX_BODY_BYTES) {
        // Cancel on the very read that crosses the cap: never pull another chunk.
        cancelled = true;
        void reader.cancel().catch(() => undefined);
        throw capError();
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    if (!cancelled) {
      try {
        reader.releaseLock();
      } catch {
        // An errored stream (aborted mid-read) has nothing left to release.
      }
    }
  }
}

function declaredBodyLength(response: Response): number | null {
  const header = response.headers.get("content-length");
  if (header === null) return null;
  const declared = Number(header);
  return Number.isFinite(declared) ? declared : null;
}

function releaseUnreadBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function capError(): Error {
  return new Error(`slot response body exceeds ${String(SLOT_RESPONSE_MAX_BODY_BYTES)} bytes`);
}

function readNumberField(value: unknown, key: string): number | null {
  if (!value || typeof value !== "object") return null;
  const field = (value as Record<string, unknown>)[key];
  if (typeof field !== "number" || !Number.isFinite(field)) return null;
  return field;
}

function readStringField(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object") return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : null;
}

function hasRequestHandleCapability(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const slots = (value as Record<string, unknown>)["slots"];
  if (!slots || typeof slots !== "object") return false;
  const version = (slots as Record<string, unknown>)["api_version"];
  if (typeof version !== "number" || !Number.isFinite(version) || version < 2) return false;
  return (slots as Record<string, unknown>)["supports_request_handle"] === true;
}

function hasSaveHandleCapability(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const slots = (value as Record<string, unknown>)["slots"];
  if (!slots || typeof slots !== "object") return false;
  const version = (slots as Record<string, unknown>)["api_version"];
  if (typeof version !== "number" || !Number.isFinite(version) || version < 2) return false;
  return (slots as Record<string, unknown>)["supports_save_handle"] === true;
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === "string" ? error : "Unknown error");
}
