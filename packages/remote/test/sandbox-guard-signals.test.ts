import { expect, test } from "bun:test";

import type {
  InferenceObservations,
  InferenceRun,
} from "../src/workload/inference-observations.js";

import {
  createDecodeProbe,
  createPassiveObserver,
  createSliceThrottle,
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
  expect(await probe()).toBeUndefined();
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
  ).toBeUndefined();
  expect(calls).toBe(0);
  expect(
    await createDecodeProbe({ url: "http://127.0.0.1:19001", tokens: 32, fetch: fetcher })(),
  ).toBeUndefined();
});
test("probe requires timings", async () => {
  const fetcher: NonNullable<Parameters<typeof createDecodeProbe>[0]["fetch"]> = () =>
    Promise.resolve(Response.json({}));
  expect(
    await createDecodeProbe({ url: "http://127.0.0.1:19001", tokens: 32, fetch: fetcher })(),
  ).toBeUndefined();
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
  expect(await observe()).toEqual({ samples: [], traffic: true });
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 100 }]);
  expect((await observe()).samples).toEqual([]);
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 100 }]);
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
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 100 }]);
});

test("run records take precedence over engine counters", async () => {
  let reading = counterObservation(1000, 10, 1, [run("a")]);
  const observe = createPassiveObserver(() => Promise.resolve(reading));
  await observe();
  reading = counterObservation(2000, 20, 1, [run("a"), run("b", "completed", 40)]);
  expect((await observe()).samples).toEqual([{ source: "work", decodeTps: 40 }]);
});

test("processing requests count as traffic when slots are unavailable", async () => {
  expect(
    (await createPassiveObserver(() => Promise.resolve(counterObservation(1, 1, 2)))()).traffic,
  ).toBe(true);
  expect(
    (await createPassiveObserver(() => Promise.resolve(counterObservation(1, 1, 0)))()).traffic,
  ).toBe(false);
});
