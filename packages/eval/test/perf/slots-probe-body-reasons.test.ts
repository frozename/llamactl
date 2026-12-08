import { describe, expect, test } from "bun:test";

import { probeEngineSlots } from "../../src/perf/client.js";

interface RecordedRequest {
  url: string;
  method: string;
}

function recordingFetch(respond: (url: string) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    requests.push({ url, method });
    return Promise.resolve(respond(url));
  };
  return { fetchImpl: fetchImpl as typeof fetch, requests };
}

async function probeBodyReason(respond: () => Response): Promise<string> {
  const fake = recordingFetch(() => respond());
  const result = await probeEngineSlots("http://127.0.0.1:9/", { fetchImpl: fake.fetchImpl });
  expect(result.slots).toBeNull();
  if (result.slots !== null) throw new Error("expected slots to be null");
  return result.reason;
}

describe("#521 probeEngineSlots names the /props body cause", () => {
  const INVALID_TOTAL_SLOTS: readonly (readonly [string, unknown, string])[] = [
    [
      "0",
      0,
      "GET http://127.0.0.1:9/props carried total_slots 0, not a positive integer; engine slot count unknown",
    ],
    [
      "-1",
      -1,
      "GET http://127.0.0.1:9/props carried total_slots -1, not a positive integer; engine slot count unknown",
    ],
    [
      "1.5",
      1.5,
      "GET http://127.0.0.1:9/props carried total_slots 1.5, not a positive integer; engine slot count unknown",
    ],
    [
      '"4"',
      "4",
      'GET http://127.0.0.1:9/props carried total_slots "4", not a positive integer; engine slot count unknown',
    ],
    [
      "null",
      null,
      "GET http://127.0.0.1:9/props carried total_slots null, not a positive integer; engine slot count unknown",
    ],
  ];

  for (const [label, totalSlots, expected] of INVALID_TOTAL_SLOTS) {
    test(`names invalid total_slots ${label}`, async () => {
      const reason = await probeBodyReason(() => Response.json({ total_slots: totalSlots }));

      expect(reason).toBe(expected);
    });
  }

  const NO_TOTAL_SLOTS: readonly (readonly [string, () => Response])[] = [
    ["an object without total_slots", (): Response => Response.json({})],
    ["an array", (): Response => Response.json([4])],
  ];

  for (const [label, respond] of NO_TOTAL_SLOTS) {
    test(`names a JSON body with ${label}`, async () => {
      const reason = await probeBodyReason(respond);

      expect(reason).toBe(
        "GET http://127.0.0.1:9/props carried no total_slots; engine slot count unknown",
      );
    });
  }

  test("names a non-JSON body without mentioning total_slots", async () => {
    const reason = await probeBodyReason(() => new Response("x", { status: 200 }));
    const prefix = "GET http://127.0.0.1:9/props returned a non-JSON body: ";
    const suffix = "; engine slot count unknown";

    expect(reason.startsWith(prefix)).toBe(true);
    expect(reason.endsWith(suffix)).toBe(true);
    expect(reason).not.toContain("total_slots");
    const middle = reason.slice(prefix.length, reason.length - suffix.length);
    expect(middle.trim().length).toBeGreaterThan(0);
  });

  test("keeps a positive integer total_slots successful", async () => {
    const fake = recordingFetch(() => Response.json({ total_slots: 4 }));

    const result = await probeEngineSlots("http://127.0.0.1:9/", { fetchImpl: fake.fetchImpl });

    expect(result).toEqual({ slots: 4, reason: null });
  });
});
