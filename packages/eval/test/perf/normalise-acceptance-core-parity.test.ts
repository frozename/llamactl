import { normaliseCompletionTelemetry } from "@llamactl/core/telemetry/completion-telemetry";
import { describe, expect, test } from "bun:test";

import { normaliseAcceptance } from "../../src/perf/normalise.js";

// Core's completion telemetry reads draft counts with the same rules as
// normaliseAcceptance. The two are kept separate because the perf spec pins
// each reason inside normaliseAcceptance; this table keeps them from drifting.
const payloads: [string, unknown][] = [
  ["valid llama.cpp timings", { timings: { draft_n: 100, draft_n_accepted: 75 } }],
  ["valid usage counts", { usage: { draft_tokens: 10, draft_tokens_accepted: 5 } }],
  ["valid gufo counts", { usage: { gufo: { draft_tokens: 20, draft_tokens_accepted: 4 } } }],
  ["valid kapitsa counts", { usage: { kapitsa: { draft_tokens: 8, draft_tokens_accepted: 8 } } }],
  ["an impossible ratio", { timings: { draft_n: 100, draft_n_accepted: 120 } }],
  ["drafted tokens without an accepted count", { timings: { draft_n: 12 } }],
  ["negative drafted tokens", { timings: { draft_n: -4, draft_n_accepted: 2 } }],
  ["fractional drafted tokens", { timings: { draft_n: 10.5, draft_n_accepted: 7 } }],
  ["negative accepted tokens", { timings: { draft_n: 10, draft_n_accepted: -1 } }],
  ["fractional accepted tokens", { timings: { draft_n: 10, draft_n_accepted: 7.5 } }],
  ["zero drafted tokens", { timings: { draft_n: 0 } }],
  ["no draft fields", { usage: { prompt_tokens: 5, completion_tokens: 5 } }],
  ["a non-numeric drafted count", { timings: { draft_n: "12", draft_n_accepted: 6 } }],
  ["timings accepted-only", { timings: { draft_n_accepted: 6 } }],
  ["a null drafted count", { timings: { draft_n: null, draft_n_accepted: 6 } }],
  ["usage accepted-only", { usage: { draft_tokens_accepted: 7 } }],
  ["gufo accepted-only", { usage: { gufo: { draft_tokens_accepted: 9 } } }],
  ["kapitsa accepted-only", { usage: { kapitsa: { draft_tokens_accepted: 4 } } }],
  ["a negative accepted-only count", { timings: { draft_n_accepted: -1 } }],
  ["a non-numeric accepted-only count", { timings: { draft_n_accepted: "6" } }],
  [
    "an accepted-only source before a valid one",
    { timings: { draft_n_accepted: 6 }, usage: { draft_tokens: 10, draft_tokens_accepted: 5 } },
  ],
  [
    "an accepted-only source before a partial one",
    { timings: { draft_n_accepted: 6 }, usage: { kapitsa: { draft_tokens: 8 } } },
  ],
  [
    "a malformed source before an accepted-only one",
    { timings: { draft_n: -1, draft_n_accepted: 0 }, usage: { draft_tokens_accepted: 5 } },
  ],
  [
    "a partial source before a zero-drafted one",
    { timings: { draft_n: 12 }, usage: { draft_tokens: 0 } },
  ],
  [
    "an accepted-only source before an impossible ratio",
    { timings: { draft_n_accepted: 6 }, usage: { draft_tokens: 10, draft_tokens_accepted: 11 } },
  ],
];

describe("spec_acceptance and core completion telemetry agree on draft counts", () => {
  test.each(payloads)("%s", (_name, payload) => {
    const metric = normaliseAcceptance(payload);
    const record = normaliseCompletionTelemetry(payload, { runtime: "llamacpp", ingress: "chat" });

    if (metric.status === "ok") {
      expect(record.draftProposed.status).toBe("ok");
      expect(record.draftAccepted.status).toBe("ok");
      if (record.draftProposed.status !== "ok" || record.draftAccepted.status !== "ok") return;
      expect(record.draftAccepted.value / record.draftProposed.value).toBe(metric.value);
      return;
    }
    const unavailable = { status: "unavailable" as const, reason: metric.reason };
    expect(record.draftProposed).toEqual(unavailable);
    expect(record.draftAccepted).toEqual(unavailable);
  });
});
