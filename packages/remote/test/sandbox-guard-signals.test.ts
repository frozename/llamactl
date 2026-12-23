import { expect, spyOn, test } from "bun:test";

import type {
  InferenceObservations,
  InferenceRun,
} from "../src/workload/inference-observations.js";

import { createDecodeGuard, type GuardHistoryTick } from "../src/sandbox/decode-guard.js";
import {
  createDecodeProbe,
  createPassiveObserver,
  createSliceThrottle,
  matchProbeRoute,
  runSliceQuota,
  sliceQuotaArgv,
} from "../src/sandbox/guard-signals.js";

const run = (
  id: string | null,
  state: InferenceRun["state"] = "completed",
  decodeTps = 50,
): InferenceRun => ({
  id,
  at: null,
  state,
  decodeTps,
  promptN: null,
  cachedN: null,
  generatedN: null,
  prefillTps: null,
  ttftMs: null,
  queueMs: null,
  durationMs: null,
});

// Kills: spawner-verb
test("real quota spawner passes the exact command to its spawn seam", async () => {
  let command: string[] = [];
  const result = await runSliceQuota(123, (options) => {
    command = options.cmd;
    return {
      exited: Promise.resolve(0),
      kill: (): void => {
        return;
      },
    };
  });
  expect(result.code).toBe(0);
  expect(command).toEqual([...sliceQuotaArgv(123)]);
});

// Kills: unknown-traffic
test("unknown observations count as traffic", async () => {
  const base = observation([]);
  const workload = base.workloads[0];
  if (!workload) throw new Error("missing fixture");
  for (const workloads of [
    [],
    [{ ...workload, slots: null, queued: null }],
    [{ ...workload, slots: [{ processing: null } as NonNullable<typeof workload.slots>[number]] }],
  ]) {
    expect(
      (await createPassiveObserver(() => Promise.resolve({ ...base, workloads }))()).traffic,
    ).toBe(true);
  }
});

// Kills: probe-timeout, probe-size, ipv6-loopback
test("probe supplies a signal, bounds the body, and accepts IPv6 loopback", async () => {
  let signal: AbortSignal | null | undefined;
  let target = "";
  const probe = createDecodeProbe({
    url: "http://[::1]:19001",
    tokens: 32,
    fetch: (url, init) => {
      target = url.toString();
      signal = init.signal;
      return Promise.resolve(
        new Response(
          JSON.stringify({ timings: { predicted_per_second: 42 }, padding: "x".repeat(70000) }),
        ),
      );
    },
  });
  expect(await probe()).toEqual({ failure: "invalid-body" });
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(target).toBe("http://[::1]:19001/v1/chat/completions");
});

// Kills: zero-quota
test("quota rejects zero", () => {
  expect(() => sliceQuotaArgv(0)).toThrow();
});
function observation(runs: InferenceRun[] | null, queued = 0): InferenceObservations {
  return {
    sampledAt: "",
    nodeMemory: {} as InferenceObservations["nodeMemory"],
    workloads: [{ workload: "work", runs, slots: null, capacity: null, queued }],
  };
}
test("observer seeds history", async () => {
  const observe = createPassiveObserver(() => Promise.resolve(observation([run("a")])));
  expect((await observe()).samples).toEqual([]);
});
test("observer emits only new completed positive runs", async () => {
  let runs = [run("a")];
  const observe = createPassiveObserver(() => Promise.resolve(observation(runs)));
  await observe();
  runs = [
    run("a"),
    run("b"),
    run("c", "failed"),
    run("d", "cancelled"),
    run("e", "completed", 0),
    run(null),
  ];
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 50 }]);
});
test("null runs retain seen keys", async () => {
  let runs: InferenceRun[] | null = [run("a")];
  const observe = createPassiveObserver(() => Promise.resolve(observation(runs)));
  await observe();
  runs = null;
  await observe();
  runs = [run("a")];
  expect((await observe()).samples).toEqual([]);
});
test("queued traffic and failures fail safe", async () => {
  expect((await createPassiveObserver(() => Promise.resolve(observation([], 1)))()).traffic).toBe(
    true,
  );
  expect(await createPassiveObserver(() => Promise.reject(new Error("unavailable")))()).toEqual({
    samples: [],
    traffic: true,
  });
});
test("probe sends bounded completion request and parses timing", async () => {
  let target = "";
  let init: RequestInit | undefined;
  const fetcher: NonNullable<Parameters<typeof createDecodeProbe>[0]["fetch"]> = (
    input,
    options,
  ) => {
    target = input.toString();
    init = options;
    return Promise.resolve(Response.json({ timings: { predicted_per_second: 42 } }));
  };
  const probe = createDecodeProbe({ url: "http://127.0.0.1:19001", tokens: 32, fetch: fetcher });
  expect(await probe()).toBe(42);
  expect(target).toBe("http://127.0.0.1:19001/v1/chat/completions");
  expect(init?.method).toBe("POST");
  expect(init?.redirect).toBe("error");
  expect(JSON.parse(typeof init?.body === "string" ? init.body : "null")).toMatchObject({
    max_tokens: 32,
    temperature: 0,
    stream: false,
  });
});
test("probe rejects remote and failed requests", async () => {
  let calls = 0;
  const fetcher: NonNullable<Parameters<typeof createDecodeProbe>[0]["fetch"]> = () => {
    calls++;
    return Promise.resolve(new Response("", { status: 500 }));
  };
  expect(
    await createDecodeProbe({ url: "https://example.com", tokens: 32, fetch: fetcher })(),
  ).toEqual({ failure: "not-loopback" });
  expect(calls).toBe(0);
  expect(
    await createDecodeProbe({ url: "http://127.0.0.1:19001", tokens: 32, fetch: fetcher })(),
  ).toEqual({ failure: "http-500" });
});
test("probe requires timings", async () => {
  const fetcher: NonNullable<Parameters<typeof createDecodeProbe>[0]["fetch"]> = () =>
    Promise.resolve(Response.json({}));
  expect(
    await createDecodeProbe({ url: "http://127.0.0.1:19001", tokens: 32, fetch: fetcher })(),
  ).toEqual({ failure: "no-timings" });
});
test("quota command is exact and validates integers", () => {
  expect(sliceQuotaArgv(200)).toEqual([
    "systemctl",
    "--user",
    "set-property",
    "--runtime",
    "llsbx.slice",
    "CPUQuota=200%",
  ]);
  expect(() => sliceQuotaArgv(-1)).toThrow();
  expect(() => sliceQuotaArgv(1.5)).toThrow();
});
test("throttle reports runner success and failures", async () => {
  expect(await createSliceThrottle(() => Promise.resolve({ code: 0 }))(200)).toBe(true);
  expect(await createSliceThrottle(() => Promise.resolve({ code: 1 }))(200)).toBe(false);
  expect(await createSliceThrottle(() => Promise.reject(new Error("failed")))(200)).toBe(false);
});
test("late workload seeds independently and missing workload keeps history", async () => {
  let workloads = observation([run("a")]).workloads;
  const observe = createPassiveObserver(() => Promise.resolve({ ...observation([]), workloads }));
  await observe();
  workloads = [];
  await observe();
  const later = observation([run("b")]).workloads[0];
  if (later === undefined) throw new Error("missing fixture");
  workloads = [...observation([run("a")]).workloads, { ...later, workload: "later" }];
  expect((await observe()).samples).toEqual([]);
  workloads = [{ ...later, runs: [run("b"), run("c")], workload: "later" }];
  expect((await observe()).samples).toEqual([{ source: "later", decodeTps: 50 }]);
});
test("waiting and processing indicate traffic", async () => {
  const base = observation([]);
  const workload = base.workloads[0];
  if (workload === undefined) throw new Error("missing fixture");
  const waiting = createPassiveObserver(() =>
    Promise.resolve({ ...base, workloads: [{ ...workload, waiting: 1 }] }),
  );
  expect((await waiting()).traffic).toBe(true);
  const slot = { processing: true } as NonNullable<typeof workload.slots>[number];
  const processing = createPassiveObserver(() =>
    Promise.resolve({ ...base, workloads: [{ ...workload, slots: [slot] }] }),
  );
  expect((await processing()).traffic).toBe(true);
});

function counterObservation(
  predictedTokens: number,
  predictedSeconds: number,
  processing = 1,
  runs: InferenceRun[] | null = null,
): InferenceObservations {
  const base = observation(runs);
  const workload = base.workloads[0];
  if (workload === undefined) throw new Error("missing fixture");
  return {
    ...base,
    workloads: [{ ...workload, engineCounters: { predictedTokens, predictedSeconds, processing } }],
  };
}

test("observer derives a busy-time decode rate from engine counters", async () => {
  const readings = [
    counterObservation(1000, 10),
    counterObservation(1500, 15),
    counterObservation(1520, 15.1),
    counterObservation(1600, 16),
  ];
  const observe = createPassiveObserver(() => {
    const next = readings.shift();
    if (next === undefined) throw new Error("no reading");
    return Promise.resolve(next);
  });
  // The engine is busy from the first read, so each delta reaches back past it.
  expect(await observe()).toEqual({ samples: [], traffic: true });
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 100, spanTicks: 2 }]);
  expect((await observe()).samples).toEqual([]);
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 100, spanTicks: 4 }]);
});

test("observer reseeds engine counters after an engine restart", async () => {
  const readings = [
    counterObservation(1000, 10),
    counterObservation(100, 1),
    counterObservation(300, 3),
  ];
  const observe = createPassiveObserver(() =>
    Promise.resolve(readings.shift() ?? observation(null)),
  );
  await observe();
  expect((await observe()).samples).toEqual([]);
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 100, spanTicks: 3 }]);
});

test("run records take precedence over engine counters", async () => {
  let reading = counterObservation(1000, 10, 1, [run("a")]);
  const observe = createPassiveObserver(() => Promise.resolve(reading));
  await observe();
  reading = counterObservation(2000, 20, 1, [run("a"), run("b", "completed", 40)]);
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 40, spanTicks: 2 }]);
});

test("an engine counter delta spans back to when the workload was last seen quiet", async () => {
  const readings = [
    counterObservation(1000, 10, 1),
    counterObservation(1500, 15, 1),
    // Nothing finished and nothing is in flight, so later generation starts after this read.
    counterObservation(1500, 15, 0),
    counterObservation(2000, 20, 1),
    counterObservation(2500, 25, 1),
  ];
  const observe = createPassiveObserver(() =>
    Promise.resolve(readings.shift() ?? observation(null)),
  );
  const samples = [];
  for (let read = 0; read < 5; read++) samples.push((await observe()).samples);
  expect(samples).toEqual([
    [],
    [{ source: "work", decodeTps: 100, spanTicks: 2 }],
    [],
    [{ source: "work", decodeTps: 100 }],
    [{ source: "work", decodeTps: 100, spanTicks: 2 }],
  ]);
});

test("a new run spans back to the last quiet read, bounded by its own duration", async () => {
  const timed = (id: string, durationMs: number): InferenceRun => ({ ...run(id), durationMs });
  const readings = [
    observation([run("a")], 1),
    observation([run("a"), run("b")], 1),
    observation([run("a"), run("b")], 0),
    observation([run("a"), run("b"), run("c")], 1),
    observation([run("a"), run("b"), run("c"), timed("d", 7000)], 1),
    observation([run("a"), run("b"), run("c"), timed("d", 7000), timed("e", 3000)], 1),
  ];
  const observe = createPassiveObserver(() =>
    Promise.resolve(readings.shift() ?? observation(null)),
  );
  const samples = [];
  for (let read = 0; read < 6; read++) samples.push((await observe()).samples);
  expect(samples).toEqual([
    [],
    [{ source: "work", decodeTps: 50, spanTicks: 2 }],
    [],
    [{ source: "work", decodeTps: 50 }],
    [{ source: "work", decodeTps: 50, spanTicks: 2 }],
    [{ source: "work", decodeTps: 50, spanTicks: 2 }],
  ]);
});

test("processing requests count as traffic when slots are unavailable", async () => {
  expect(
    (await createPassiveObserver(() => Promise.resolve(counterObservation(1, 1, 2)))()).traffic,
  ).toBe(true);
  expect(
    (await createPassiveObserver(() => Promise.resolve(counterObservation(1, 1, 0)))()).traffic,
  ).toBe(false);
});

type Fetcher = NonNullable<Parameters<typeof createDecodeProbe>[0]["fetch"]>;
const timings = (): Promise<Response> =>
  Promise.resolve(Response.json({ timings: { predicted_per_second: 42 } }));

test("probe names the reason a request failed", async () => {
  const reasons = [];
  for (const respond of [
    (): Promise<Response> => Promise.resolve(new Response("", { status: 401 })),
    (): Promise<Response> => Promise.resolve(new Response("", { status: 403 })),
    (): Promise<Response> => Promise.resolve(new Response("", { status: 404 })),
    (): Promise<Response> => Promise.resolve(new Response("not json")),
    (): Promise<Response> => Promise.reject(new DOMException("slow", "TimeoutError")),
    (): Promise<Response> => Promise.reject(new TypeError("connection refused")),
  ])
    reasons.push(
      await createDecodeProbe({ url: "http://127.0.0.1:19001", tokens: 32, fetch: respond })(),
    );
  expect(reasons).toEqual([
    { failure: "unauthorized" },
    { failure: "unauthorized" },
    { failure: "http-404" },
    { failure: "invalid-body" },
    { failure: "timeout" },
    { failure: "unreachable" },
  ]);
});

test("probe sends the configured engine credential and nothing else", async () => {
  const seen: (string | null)[] = [];
  const fetcher: Fetcher = (_url, init) => {
    seen.push(new Headers(init.headers).get("authorization"));
    return timings();
  };
  await createDecodeProbe({ url: "http://127.0.0.1:19001", tokens: 32, fetch: fetcher })();
  await createDecodeProbe({
    url: "http://127.0.0.1:19001",
    tokens: 32,
    fetch: fetcher,
    credential: "fixture-engine-key",
  })();
  expect(seen).toEqual([null, "Bearer fixture-engine-key"]);
});

test("probe sends nothing to an address no local inference route serves", async () => {
  const bodies: unknown[] = [];
  const fetcher: Fetcher = (_url, init) => {
    bodies.push(JSON.parse(typeof init.body === "string" ? init.body : "null"));
    return timings();
  };
  let routes = [{ workload: "other", host: "127.0.0.1", port: 19002, model: "other" }];
  const probe = createDecodeProbe({
    url: "http://127.0.0.1:19001",
    tokens: 32,
    fetch: fetcher,
    routes: () => routes,
  });
  expect(await probe()).toEqual({ failure: "no-route" });
  expect(bodies).toEqual([]);
  routes = [{ workload: "chat", host: "127.0.0.1", port: 19001, model: "chat-model" }];
  expect(await probe()).toBe(42);
  routes = [{ workload: "wide", host: "0.0.0.0", port: 19001, model: "wide-model" }];
  expect(await probe()).toBe(42);
  expect(bodies).toMatchObject([{ model: "chat-model" }, { model: "wide-model" }]);
  const ipv6 = createDecodeProbe({
    url: "http://[::1]:19001",
    tokens: 32,
    fetch: fetcher,
    routes: () => [{ workload: "six", host: "::1", port: 19001, model: "six" }],
  });
  expect(await ipv6()).toBe(42);
});

test("a probe 401 is surfaced in the offer, the history and a warning", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    let status = 401;
    let now = 0;
    const history: GuardHistoryTick[] = [];
    const guard = createDecodeGuard({
      thresholds: { windowS: 60, openAtOrAbove: 0.92, closedBelow: 0.85, preemptAfterS: 120 },
      history: {
        record: (tick) => {
          history.push(tick);
        },
      },
      cpuQuotaPct: 400,
      throttleEnabled: false,
      observe: () => Promise.resolve({ samples: [], traffic: false }),
      probe: createDecodeProbe({
        url: "http://127.0.0.1:19001",
        tokens: 32,
        fetch: () => (status === 200 ? timings() : Promise.resolve(new Response("", { status }))),
      }),
      setQuota: () => Promise.resolve(true),
      nowMs: () => now,
      schedule: () => (): void => {
        return;
      },
    });
    guard.start({
      wake: (): void => {
        return;
      },
      leases: {
        active: () => Promise.resolve([{ leaseId: "a", client: "c", preemptible: true }]),
        preempt: () => Promise.resolve(),
      },
    });
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
    await guard.tick();
    await flush();
    now = 15000;
    await guard.tick();
    await flush();
    expect(guard.probeFailures()).toBe(2);
    expect(guard.probes()).toContainEqual({
      workload: "guard:probe-failed:unauthorized",
      value: 2,
      ok: false,
    });
    expect(history.at(-1)?.conditions).toContainEqual({
      name: "probe-failed:unauthorized",
      value: 2,
    });
    expect(history.at(-1)?.probeFailures).toBe(2);
    const warnings = warn.mock.calls.map((call) => call.join(" "));
    expect(warnings.filter((line) => line.includes("unauthorized"))).toHaveLength(1);
    status = 200;
    now = 30000;
    await guard.tick();
    expect(guard.probes().some((p) => p.workload.startsWith("guard:probe-failed"))).toBe(false);
    expect(guard.probeFailures()).toBe(2);
  } finally {
    warn.mockRestore();
  }
});

test("a probe URL matches a route only on an address family the route answers", () => {
  const matches = (url: string, host: string): boolean =>
    matchProbeRoute(url, [{ workload: "w", host, port: 19001, model: "m" }]) !== undefined;
  const v4 = "http://127.0.0.1:19001";
  const v6 = "http://[::1]:19001";
  expect([v4, v6].map((url) => matches(url, "127.0.0.1"))).toEqual([true, false]);
  expect([v4, v6].map((url) => matches(url, "::1"))).toEqual([false, true]);
  expect([v4, v6].map((url) => matches(url, "[::1]"))).toEqual([false, true]);
  expect([v4, v6].map((url) => matches(url, "0.0.0.0"))).toEqual([true, false]);
  // An IPv6 wildcard bind is dual-stack unless the engine sets IPV6_V6ONLY.
  expect([v4, v6].map((url) => matches(url, "::"))).toEqual([true, true]);
  expect([v4, v6].map((url) => matches(url, "localhost"))).toEqual([true, true]);
  expect(matches("http://127.0.0.1:19002", "0.0.0.0")).toBe(false);
});
