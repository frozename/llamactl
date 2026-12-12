/* eslint-disable @typescript-eslint/require-await -- Outcome fakes answer synchronously, so their async bodies have nothing to await; every request still goes through the injected fetcher, never global fetch. */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type CostGuardianConfig,
  CostGuardianConfigSchema,
  type GuardianDecision,
  postGuardianWebhook,
  type RunbookToolClient,
  runCostGuardianTick,
  type ToolCallInput,
  type WebhookFetcher,
  type WebhookOutcome,
} from "../src/index.js";
import { mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

/**
 * Outcome-plane tests for the cost-guardian webhook: the exact shape
 * of every `WebhookOutcome` branch, the error-text fallback chain, the
 * AbortController timeout, and how the tick journals the resulting
 * status. `cost-guardian-webhook.test.ts` covers payload shape and
 * routing; nothing here touches the network — timers run on Bun's
 * fake clock and requests run on injected fetchers.
 */

const HOOK_URL = "https://example.com/cost-alerts";
const DEFAULT_TIMEOUT_MS = 5_000;
const SHORT_TIMEOUT_MS = 250;
const LONG_TIMEOUT_MS = 9_000;

const DECISION: GuardianDecision = {
  ts: "2026-04-19T00:00:00Z",
  tier: "warn",
  reason: "daily 60%",
  thresholdCrossed: 0.5,
  deregisterTarget: null,
};

async function post(fetcher: WebhookFetcher, timeoutMs?: number): Promise<WebhookOutcome> {
  return await postGuardianWebhook({
    url: HOOK_URL,
    decision: DECISION,
    fetcher,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function failureOf(outcome: WebhookOutcome): { error: string; status: number } {
  if (outcome.ok) {
    throw new Error(`expected a failed webhook outcome, got ${JSON.stringify(outcome)}`);
  }
  return { error: outcome.error, status: outcome.status };
}

interface SignalBox {
  signal: AbortSignal | undefined;
}

type FakeResponse = {
  ok: boolean;
  status: number;
  text?: () => Promise<string>;
};

/** Answers only once the timeout has aborted the signal, i.e. a hook that
 *  replies after the caller already gave up on it. */
function responderAfterAbort(settled: FakeResponse): WebhookFetcher {
  return (_url, init) =>
    new Promise<FakeResponse>((resolve) => {
      init.signal?.addEventListener("abort", () => {
        resolve(settled);
      });
    });
}

/**
 * A fetcher that hangs like a wedged endpoint: it never settles on its
 * own, only when the signal handed to it aborts, the way real fetch
 * rejects an aborted request.
 */
function hangingFetcher(box: SignalBox): WebhookFetcher {
  return (_url, init) => {
    box.signal = init.signal;
    return new Promise<{ ok: boolean; status: number }>((_resolve, reject) => {
      const signal = init.signal;
      if (!signal) {
        reject(new Error("fake fetcher was handed no abort signal"));
        return;
      }
      signal.addEventListener("abort", () => {
        reject(new Error("The operation was aborted"));
      });
    });
  };
}

describe("postGuardianWebhook — outcome statuses", () => {
  test("ok:true returns the response status verbatim (204 is not rewritten to 200)", async () => {
    const fetcher: WebhookFetcher = async () => ({ ok: true, status: 204 });
    expect(await post(fetcher)).toEqual({ ok: true, status: 204 });
  });

  test("ok:true never consumes the response body", async () => {
    let textCalls = 0;
    const fetcher: WebhookFetcher = async () => ({
      ok: true,
      status: 200,
      text: async (): Promise<string> => {
        textCalls += 1;
        return "body a success path must not read";
      },
    });
    expect(await post(fetcher)).toEqual({ ok: true, status: 200 });
    expect(textCalls).toBe(0);
  });

  test("ok:false carries the response status beside the body, never a flattened 0", async () => {
    const fetcher: WebhookFetcher = async () => ({
      ok: false,
      status: 429,
      text: async () => "rate limited by the hook",
    });
    expect(await post(fetcher)).toEqual({
      ok: false,
      status: 429,
      error: "rate limited by the hook",
    });
  });

  test("a rejected fetcher reports status 0 with the rejection message", async () => {
    const fetcher: WebhookFetcher = () => Promise.reject(new Error("ECONNRESET"));
    expect(await post(fetcher)).toEqual({ ok: false, status: 0, error: "ECONNRESET" });
  });
});

describe("postGuardianWebhook — error text fallbacks", () => {
  test("an oversized error body is truncated at exactly 300 characters", async () => {
    const fetcher: WebhookFetcher = async () => ({
      ok: false,
      status: 500,
      text: async () => "x".repeat(301),
    });
    const { error } = failureOf(await post(fetcher));
    expect(error).toHaveLength(300);
    expect(error).toBe("x".repeat(300));
  });

  test("an error body of exactly 300 characters survives whole", async () => {
    const fetcher: WebhookFetcher = async () => ({
      ok: false,
      status: 500,
      text: async () => "y".repeat(300),
    });
    const { error } = failureOf(await post(fetcher));
    expect(error).toHaveLength(300);
    expect(error).toBe("y".repeat(300));
  });

  test("an empty error body falls back to the HTTP status summary", async () => {
    const fetcher: WebhookFetcher = async () => ({
      ok: false,
      status: 500,
      text: async () => "",
    });
    expect(await post(fetcher)).toEqual({ ok: false, status: 500, error: "HTTP 500" });
  });

  test("a response object without text() still keeps its status and summarizes", async () => {
    const fetcher: WebhookFetcher = async () => ({ ok: false, status: 503 });
    expect(await post(fetcher)).toEqual({ ok: false, status: 503, error: "HTTP 503" });
  });

  test("text() resolving to undefined falls back to the HTTP status summary", async () => {
    const fetcher: WebhookFetcher = async () => ({
      ok: false,
      status: 502,
      // A gateway can answer 502 with a reader that yields nothing at all.
      text: async () => undefined as unknown as string,
    });
    expect(await post(fetcher)).toEqual({ ok: false, status: 502, error: "HTTP 502" });
  });

  test("text() rejecting keeps the HTTP status instead of becoming a transport error", async () => {
    const fetcher: WebhookFetcher = async () => ({
      ok: false,
      status: 504,
      text: async (): Promise<string> => {
        throw new Error("body stream reset");
      },
    });
    expect(await post(fetcher)).toEqual({ ok: false, status: 504, error: "HTTP 504" });
  });

  test("a rejection with no usable message falls back to a fixed string", async () => {
    const emptyMessage: WebhookFetcher = async () => {
      throw new Error("");
    };
    expect(await post(emptyMessage)).toEqual({
      ok: false,
      status: 0,
      error: "webhook fetcher threw",
    });

    // Some SDKs reject with a plain error-shaped object instead of an Error.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is exactly what this fake has to produce
    const notAnError: WebhookFetcher = () => Promise.reject({ code: "ERR_STREAM_PREMATURE_CLOSE" });
    expect(await post(notAnError)).toEqual({
      ok: false,
      status: 0,
      error: "webhook fetcher threw",
    });
  });
});

describe("postGuardianWebhook — the abort timer", () => {
  test("the default 5 s timeout aborts a wedged endpoint at exactly 5000 ms", async () => {
    const box: SignalBox = { signal: undefined };
    jest.useFakeTimers();
    try {
      const inflight = postGuardianWebhook({
        url: HOOK_URL,
        decision: DECISION,
        fetcher: hangingFetcher(box),
      });
      jest.advanceTimersByTime(DEFAULT_TIMEOUT_MS - 1);
      expect(box.signal?.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(box.signal?.aborted).toBe(true);
      expect(await inflight).toEqual({
        ok: false,
        status: 0,
        error: "The operation was aborted",
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test("an explicit timeoutMs shorter than the default bounds the request earlier", async () => {
    const box: SignalBox = { signal: undefined };
    jest.useFakeTimers();
    try {
      const inflight = postGuardianWebhook({
        url: HOOK_URL,
        decision: DECISION,
        fetcher: hangingFetcher(box),
        timeoutMs: SHORT_TIMEOUT_MS,
      });
      jest.advanceTimersByTime(SHORT_TIMEOUT_MS - 1);
      expect(box.signal?.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(box.signal?.aborted).toBe(true);
      expect(await inflight).toEqual({
        ok: false,
        status: 0,
        error: "The operation was aborted",
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test("an explicit timeoutMs longer than the default keeps the request alive past 5 s", async () => {
    const box: SignalBox = { signal: undefined };
    jest.useFakeTimers();
    try {
      const inflight = postGuardianWebhook({
        url: HOOK_URL,
        decision: DECISION,
        fetcher: hangingFetcher(box),
        timeoutMs: LONG_TIMEOUT_MS,
      });
      jest.advanceTimersByTime(DEFAULT_TIMEOUT_MS);
      expect(box.signal?.aborted).toBe(false);
      jest.advanceTimersByTime(LONG_TIMEOUT_MS - DEFAULT_TIMEOUT_MS);
      expect(box.signal?.aborted).toBe(true);
      expect(await inflight).toEqual({
        ok: false,
        status: 0,
        error: "The operation was aborted",
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test("the fetcher gets a live signal that is un-aborted at call time", async () => {
    let captured: AbortSignal | undefined;
    let abortedAtCall: boolean | undefined;
    const fetcher: WebhookFetcher = async (_url, init) => {
      captured = init.signal;
      abortedAtCall = init.signal?.aborted;
      return { ok: true, status: 200 };
    };
    expect(await post(fetcher, SHORT_TIMEOUT_MS)).toEqual({ ok: true, status: 200 });
    expect(captured).toBeInstanceOf(AbortSignal);
    expect(abortedAtCall).toBe(false);
    expect(captured?.aborted).toBe(false);
  });

  test("the timeout timer is cleared once the response lands", async () => {
    jest.useFakeTimers();
    try {
      const pendingBefore = jest.getTimerCount();
      const fetcher: WebhookFetcher = async () => ({ ok: true, status: 201 });
      expect(await post(fetcher)).toEqual({ ok: true, status: 201 });
      expect(jest.getTimerCount()).toBe(pendingBefore);
    } finally {
      jest.useRealTimers();
    }
  });

  test("the timeout timer is cleared on the failure path too", async () => {
    jest.useFakeTimers();
    try {
      const pendingBefore = jest.getTimerCount();
      const fetcher: WebhookFetcher = async () => ({
        ok: false,
        status: 500,
        text: async () => "hook exploded",
      });
      expect(await post(fetcher)).toEqual({ ok: false, status: 500, error: "hook exploded" });
      expect(jest.getTimerCount()).toBe(pendingBefore);
    } finally {
      jest.useRealTimers();
    }
  });

  test("the timer aborts the signal but the fetcher's answer decides the outcome", async () => {
    // postGuardianWebhook never re-reads its own controller, so a late answer
    // — success or failure, body included — is reported as it came back.
    jest.useFakeTimers();
    try {
      const lateOk = postGuardianWebhook({
        url: HOOK_URL,
        decision: DECISION,
        fetcher: responderAfterAbort({ ok: true, status: 200 }),
        timeoutMs: SHORT_TIMEOUT_MS,
      });
      jest.advanceTimersByTime(SHORT_TIMEOUT_MS);
      expect(await lateOk).toEqual({ ok: true, status: 200 });

      const lateFailure = postGuardianWebhook({
        url: HOOK_URL,
        decision: DECISION,
        fetcher: responderAfterAbort({
          ok: false,
          status: 503,
          text: async () => "hook answered after the abort",
        }),
        timeoutMs: SHORT_TIMEOUT_MS,
      });
      jest.advanceTimersByTime(SHORT_TIMEOUT_MS);
      expect(await lateFailure).toEqual({
        ok: false,
        status: 503,
        error: "hook answered after the abort",
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("runCostGuardianTick — the journaled webhook outcome", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "guardian-outcome-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeClient(costUsd: number): RunbookToolClient {
    return {
      async callTool(
        _input: ToolCallInput,
      ): Promise<{ content: { text: string; type: string }[] }> {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                totalEstimatedCostUsd: costUsd,
                windowSince: "x",
                windowUntil: "y",
              }),
            },
          ],
        };
      },
    };
  }

  function makeConfig(): CostGuardianConfig {
    return CostGuardianConfigSchema.parse({
      budget: { daily_usd: 10 },
      webhook_url: HOOK_URL,
    });
  }

  function readJournal(path: string): Record<string, unknown>[] {
    const body = readFileSync(path, "utf8").trim();
    return body.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  function webhookEntry(entries: Record<string, unknown>[]): Record<string, unknown> {
    const found = entries.find((entry) => entry["action"] === "webhook");
    if (!found) {
      throw new Error("no webhook action entry was journaled");
    }
    return found;
  }

  test("a 204 outcome journals detail.status 204, not a generic 200", async () => {
    const fetcher: WebhookFetcher = async () => ({ ok: true, status: 204 });
    const journalPath = join(dir, "cg.jsonl");
    const decision = await runCostGuardianTick({
      tools: makeClient(6), // 60% of the daily budget → warn
      config: makeConfig(),
      journalPath,
      webhookFetcher: fetcher,
    });
    expect(decision.tier).toBe("warn");
    const action = webhookEntry(readJournal(journalPath));
    expect(action["ok"]).toBe(true);
    expect(action["detail"]).toEqual({ status: 204 });
    expect("error" in action).toBe(false);
  });

  test("a 429 outcome journals its status and message together", async () => {
    const fetcher: WebhookFetcher = async () => ({
      ok: false,
      status: 429,
      text: async () => "hook rate limited",
    });
    const journalPath = join(dir, "cg.jsonl");
    await runCostGuardianTick({
      tools: makeClient(6),
      config: makeConfig(),
      journalPath,
      webhookFetcher: fetcher,
    });
    const action = webhookEntry(readJournal(journalPath));
    expect(action["ok"]).toBe(false);
    expect(action["detail"]).toEqual({ status: 429 });
    expect(action["error"]).toBe("hook rate limited");
  });

  test("webhookTimeoutMs reaches the webhook signal, aborting a wedged hook", async () => {
    const box: SignalBox = { signal: undefined };
    jest.useFakeTimers();
    let tick: Promise<GuardianDecision> | undefined;
    try {
      tick = runCostGuardianTick({
        tools: makeClient(6),
        config: makeConfig(),
        skipJournal: true,
        webhookFetcher: hangingFetcher(box),
        webhookTimeoutMs: SHORT_TIMEOUT_MS,
      });
      // The tick reaches the webhook through awaited tool calls, so drain
      // microtasks (no timers) until the fetcher has the signal in hand.
      let drains = 0;
      while (box.signal === undefined && drains < 25) {
        drains += 1;
        await Promise.resolve();
      }
      expect(box.signal).toBeInstanceOf(AbortSignal);
      jest.advanceTimersByTime(SHORT_TIMEOUT_MS - 1);
      expect(box.signal?.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(box.signal?.aborted).toBe(true);
      expect((await tick).tier).toBe("warn");
    } finally {
      jest.useRealTimers();
    }
  });
});
