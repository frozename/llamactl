import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { expect, spyOn, test } from "bun:test";

import type {
  InferenceObservationOptions,
  InferenceObservations,
  LocalInferenceRoute,
} from "../src/workload/inference-observations.js";

import { createDecodeGuard, type GuardHistoryTick } from "../src/sandbox/decode-guard.js";
import { createGuardSignals, guardThrottleState } from "../src/sandbox/guard-signals.js";

const block = {
  enabled: true,
  cellRoot: "/tmp/guard-config-fixture",
  leaseDatabasePath: "/tmp/guard-config-fixture/leases.sqlite",
  execTokenKeyFile: "/tmp/guard-config-fixture/exec.key",
  admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
  imageAllowlist: [`registry.example/test@sha256:${"a".repeat(64)}`],
  pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
  clients: [{ id: "ci", tokenHash: "a".repeat(64), priorityCap: 2, maintenance: false }],
  dataPlane: [
    {
      flavour: "linux-container",
      host: "worker.example",
      port: 22,
      user: "cell",
      hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    },
  ],
};

type Enabled = Extract<ReturnType<typeof resolveSandboxBlock>["settings"], { enabled: true }>;

function settingsWith(overrides: Record<string, unknown>): Enabled {
  const { settings } = resolveSandboxBlock({ ...block, ...overrides }, []);
  if (!settings.enabled) throw new Error("invalid fixture settings");
  return settings;
}

function quietly<T>(run: () => T): { value: T; warnings: string[] } {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const value = run();
    return { value, warnings: warn.mock.calls.map((call) => call.join(" ")) };
  } finally {
    warn.mockRestore();
  }
}

test("guard accepts an optional per-source minimum decode rate and probe credential reference", () => {
  const settings = settingsWith({
    guard: {
      minDecodeTps: { "decode-probe": 20, chat: 12.5 },
      probe: { apiKeyRef: "env:GUARD_PROBE_KEY" },
    },
  });
  expect(settings.guard.minDecodeTps).toEqual({ "decode-probe": 20, chat: 12.5 });
  expect(settings.guard.probe.apiKeyRef).toBe("env:GUARD_PROBE_KEY");
  expect(settingsWith({}).guard).not.toHaveProperty("minDecodeTps");
  for (const guard of [
    { minDecodeTps: { "bad name": 10 } },
    { minDecodeTps: { chat: 0 } },
    { probe: { apiKeyRef: "" } },
  ])
    expect(resolveSandboxBlock({ ...block, guard }, []).settings.enabled).toBe(false);
});

test("CPU throttling is reported off unless leases run in the slice the guard adjusts", () => {
  expect(guardThrottleState("llsbx.slice", 400)).toEqual({ enabled: true });
  expect(guardThrottleState(undefined, 400)).toEqual({
    enabled: false,
    reason: "no-cgroup-parent",
  });
  expect(guardThrottleState("other.slice", 400)).toEqual({
    enabled: false,
    reason: "slice-mismatch",
  });
  expect(guardThrottleState("llsbx.slice", 0)).toEqual({ enabled: false, reason: "no-cpu-quota" });
});

test("disabled CPU throttling warns at startup and is reported in the offer and history", async () => {
  const { value: signals, warnings } = quietly(() =>
    createGuardSignals(settingsWith({ cgroupParent: "other.slice" }), {
      routes: () => [{ workload: "chat", host: "127.0.0.1", port: 8080, model: "chat" }],
      resolveCredential: () => "",
    }),
  );
  expect(signals.throttleEnabled).toBe(false);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("CPU throttling is off");
  expect(warnings[0]).toContain("llsbx.slice");
  const history: GuardHistoryTick[] = [];
  const guard = createDecodeGuard({
    thresholds: { windowS: 60, openAtOrAbove: 0.92, closedBelow: 0.85, preemptAfterS: 120 },
    history: {
      record: (tick) => {
        history.push(tick);
      },
    },
    cpuQuotaPct: 400,
    ...signals,
    observe: () => Promise.resolve({ samples: [], traffic: true }),
    setQuota: () => Promise.resolve(true),
    nowMs: () => 0,
  });
  await guard.tick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(guard.probes()).toContainEqual({
    workload: "guard:throttle-disabled:slice-mismatch",
    value: 0,
    ok: false,
  });
  expect(history.at(-1)?.conditions).toContainEqual({
    name: "throttle-disabled:slice-mismatch",
    value: 0,
  });
});

test("startup warns when the probe URL matches no local inference route", () => {
  const { warnings } = quietly(() =>
    createGuardSignals(settingsWith({ cgroupParent: "llsbx.slice" }), {
      routes: () => [{ workload: "chat", host: "127.0.0.1", port: 18100, model: "chat" }],
      resolveCredential: () => "",
    }),
  );
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("matches no local inference route");
});

test("the probe sends the resolved engine credential to the configured route", async () => {
  const seen: (string | null)[] = [];
  const engine = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push(request.headers.get("authorization"));
      return Response.json({ timings: { predicted_per_second: 42 } });
    },
  });
  try {
    const port = engine.port ?? 0;
    const refs: string[] = [];
    const { value: signals, warnings } = quietly(() =>
      createGuardSignals(
        settingsWith({
          cgroupParent: "llsbx.slice",
          guard: { probe: { url: `http://127.0.0.1:${String(port)}`, apiKeyRef: "env:KEY" } },
        }),
        {
          routes: () => [{ workload: "chat", host: "127.0.0.1", port, model: "chat" }],
          resolveCredential: (ref) => {
            refs.push(ref);
            return "fixture-engine-key";
          },
        },
      ),
    );
    expect(warnings).toEqual([]);
    expect(refs).toEqual(["env:KEY"]);
    expect(await signals.probe()).toBe(42);
    expect(seen).toEqual(["Bearer fixture-engine-key"]);
  } finally {
    await engine.stop(true);
  }
});

test("an unresolvable probe credential warns and the probe runs without it", () => {
  const { value: signals, warnings } = quietly(() =>
    createGuardSignals(
      settingsWith({ cgroupParent: "llsbx.slice", guard: { probe: { apiKeyRef: "env:MISSING" } } }),
      {
        routes: () => [{ workload: "chat", host: "127.0.0.1", port: 8080, model: "chat" }],
        resolveCredential: () => {
          throw new Error("env var MISSING is not set");
        },
      },
    ),
  );
  expect(typeof signals.probe).toBe("function");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("probe credential could not be resolved");
  expect(warnings.join("\n")).not.toContain("MISSING");
});

test("the guard's engine reads send the resolved credential only to the probed route", async () => {
  const requested: InferenceObservationOptions[] = [];
  const io = {
    routes: (): LocalInferenceRoute[] => [
      { workload: "chat", host: "127.0.0.1", port: 8080, model: "chat" },
    ],
    observations: (options: InferenceObservationOptions): Promise<InferenceObservations> => {
      requested.push(options);
      return Promise.resolve({
        sampledAt: "",
        nodeMemory: {} as InferenceObservations["nodeMemory"],
        workloads: [],
      });
    },
  };
  const keyed = quietly(() =>
    createGuardSignals(
      settingsWith({ cgroupParent: "llsbx.slice", guard: { probe: { apiKeyRef: "env:KEY" } } }),
      { ...io, resolveCredential: () => "fixture-engine-key" },
    ),
  ).value;
  const plain = quietly(() =>
    createGuardSignals(settingsWith({ cgroupParent: "llsbx.slice" }), {
      ...io,
      resolveCredential: () => "unused",
    }),
  ).value;
  await keyed.observe();
  await plain.observe();
  const [withKey, withoutKey] = requested;
  const route = (host: string, port: number): LocalInferenceRoute => ({
    workload: "chat",
    host,
    port,
    model: "m",
  });
  expect(withKey?.engineCounters).toBe(true);
  expect(withKey?.credentialFor?.(route("127.0.0.1", 8080))).toBe("fixture-engine-key");
  expect(withKey?.credentialFor?.(route("127.0.0.1", 8081))).toBeUndefined();
  expect(withKey?.credentialFor?.(route("::1", 8080))).toBeUndefined();
  expect(withoutKey?.engineCounters).toBe(true);
  expect(withoutKey?.credentialFor?.(route("127.0.0.1", 8080))).toBeUndefined();
});

const twoEngines = (): LocalInferenceRoute[] => [
  { workload: "chat", host: "127.0.0.1", port: 8080, model: "chat" },
  { workload: "embed", host: "127.0.0.1", port: 8081, model: "embed" },
];

// The warnings one guard read logs when the named workloads' engines refuse it.
async function refusalWarnings(
  guard: Record<string, unknown>,
  refused: readonly string[],
  routes: () => readonly LocalInferenceRoute[] = twoEngines,
): Promise<string[]> {
  const signals = quietly(() =>
    createGuardSignals(settingsWith({ cgroupParent: "llsbx.slice", guard }), {
      routes,
      resolveCredential: () => "fixture-engine-key",
      observations: () =>
        Promise.resolve({
          sampledAt: "",
          nodeMemory: {} as InferenceObservations["nodeMemory"],
          workloads: refused.map((workload) => ({
            workload,
            slots: null,
            capacity: null,
            queued: null,
            runs: null,
            unauthorized: true as const,
          })),
        }),
    }),
  ).value;
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await signals.observe();
    return warn.mock.calls.map((call) => call.join(" "));
  } finally {
    warn.mockRestore();
  }
}

test("a refused read of the probed workload says to set the probe credential and address", async () => {
  for (const guard of [{ probe: { apiKeyRef: "env:KEY" } }, {}])
    expect(await refusalWarnings(guard, ["chat"])).toEqual([
      "[sandbox] guard reads of workload chat were refused as unauthorized; set guard.probe.apiKeyRef to its API key and guard.probe.url to its address",
    ]);
});

test("a refused read of any other workload says that its engine must answer without a key", async () => {
  for (const guard of [{ probe: { apiKeyRef: "env:KEY" } }, {}])
    expect(await refusalWarnings(guard, ["embed"])).toEqual([
      "[sandbox] guard reads of workload embed were refused as unauthorized; the guard reads this workload without credentials, so its engine must answer /slots and /metrics without a key",
    ]);
});

test("a refused read while no route holds the probe says to set the probe credential and address", async () => {
  const elsewhere = (): LocalInferenceRoute[] => [
    { workload: "chat", host: "127.0.0.1", port: 8081, model: "chat" },
  ];
  const unreadable = (): LocalInferenceRoute[] => {
    throw new Error("routes unreadable");
  };
  for (const routes of [elsewhere, unreadable])
    for (const guard of [{ probe: { apiKeyRef: "env:KEY" } }, {}])
      expect(await refusalWarnings(guard, ["chat"], routes)).toEqual([
        "[sandbox] guard reads of workload chat were refused as unauthorized; set guard.probe.apiKeyRef to its API key and guard.probe.url to its address",
      ]);
});
