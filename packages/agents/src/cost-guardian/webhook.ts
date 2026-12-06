import type { GuardianDecision } from "@llamactl/policy";

/**
 * First real action on the cost-guardian foundation. Posts the
 * decision JSON to the configured webhook URL whenever the tick
 * decides anything other than noop. Success + failure are both
 * captured as journal action entries (caller responsible for
 * actually journaling).
 *
 * The fetcher is injectable so tests can assert the payload shape
 * and retry behaviour without hitting the network. Defaults to
 * globalThis.fetch — the Bun native fetch handles timeouts via
 * AbortSignal.timeout(). The default fetcher releases an unread
 * success body and reads at most a bounded prefix of an error body (#367).
 */

export type WebhookFetcher = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text?: () => Promise<string> }>;

export interface PostGuardianWebhookOptions {
  url: string;
  decision: GuardianDecision;
  /** Defaults to globalThis.fetch. */
  fetcher?: WebhookFetcher;
  /** Total timeout across network + server. Default 5 s. */
  timeoutMs?: number;
}

export type WebhookOutcome =
  | { ok: true; status: number }
  | { ok: false; status: number; error: string };

// #367: 4 KiB covers 300 UTF-8 characters of up to 4 bytes each.
const WEBHOOK_ERROR_MAX_BODY_BYTES = 4 * 1024;

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    return "";
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.byteLength === 0) {
        continue;
      }
      const remainingBytes = maxBytes - totalBytes;
      const chunk = value.byteLength > remainingBytes ? value.slice(0, remainingBytes) : value;
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    }
    if (totalBytes >= maxBytes) {
      await reader.cancel().catch(() => undefined);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function defaultFetcher(
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal },
): ReturnType<WebhookFetcher> {
  const fetchInit: RequestInit = {
    method: init.method,
    headers: init.headers,
    body: init.body,
    ...(init.signal ? { signal: init.signal } : {}),
  };
  return fetch(url, fetchInit).then((res) => {
    const ok = res.ok;
    const status = res.status;
    if (ok) {
      // Fire-and-forget: a cancel that never settles must not delay the ok outcome.
      void res.body?.cancel().catch(() => undefined);
      return { ok, status };
    }
    return { ok, status, text: () => readBoundedText(res, WEBHOOK_ERROR_MAX_BODY_BYTES) };
  });
}

export async function postGuardianWebhook(
  opts: PostGuardianWebhookOptions,
): Promise<WebhookOutcome> {
  const fetcher = opts.fetcher ?? defaultFetcher;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const res = await fetcher(opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "llamactl-cost-guardian/0.1",
      },
      body: JSON.stringify(opts.decision),
      signal: controller.signal,
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    let errBody = "";
    try {
      errBody = (await res.text?.()) ?? "";
    } catch {
      // best-effort
    }
    return {
      ok: false,
      status: res.status,
      error: errBody.slice(0, 300) || `HTTP ${String(res.status)}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: (err as Error).message || "webhook fetcher threw",
    };
  } finally {
    clearTimeout(timer);
  }
}
