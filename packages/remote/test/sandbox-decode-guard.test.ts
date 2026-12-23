import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { expect, test } from "bun:test";

import {
  createDecodeGuard,
  type DecodeGuard,
  type GuardLease,
  nextBand,
} from "../src/sandbox/decode-guard.js";
import { sliceQuotaArgv } from "../src/sandbox/guard-signals.js";

const thresholds = { windowS: 60, openAtOrAbove: 0.92, closedBelow: 0.85, preemptAfterS: 120 };
type Fixture = {
  guard: DecodeGuard;
  quotas: number[];
  preempted: string[];
  setNow(n: number): void;
  setValue(n: number | undefined): void;
  setTraffic(v: boolean): void;
  setLeases(v: GuardLease[]): void;
  setFail(v: boolean): void;
  setProbe(v: number | undefined): void;
  wake(): number;
  probes(): number;
};
const leaseA: GuardLease = { leaseId: "a", client: "c", preemptible: true };
function fixture(enabled = true, minDecodeTps?: Record<string, number>): Fixture {
  let now = 0;
  let value: number | undefined;
  let traffic = true;
  let leases: GuardLease[] = [];
  let fail = false;
  let wake = 0;
  let probes = 0;
  let probeValue: number | undefined;
  const quotas: number[] = [];
  const preempted: string[] = [];
  const guard = createDecodeGuard({
    thresholds: minDecodeTps === undefined ? thresholds : { ...thresholds, minDecodeTps },
    cpuQuotaPct: 400,
    throttleEnabled: enabled,
    observe: () =>
      Promise.resolve({
        samples: value === undefined ? [] : [{ source: "work", decodeTps: value }],
        traffic,
      }),
    probe: () => {
      probes++;
      return Promise.resolve(probeValue);
    },
    setQuota: (pct) => {
      quotas.push(pct);
      return Promise.resolve(!fail);
    },
    nowMs: () => now,
    schedule: () => (): void => {
      return;
    },
  });
  guard.start({
    wake: () => {
      wake++;
    },
    leases: {
      active: () => Promise.resolve(leases),
      preempt: (lease) => {
        preempted.push(lease.leaseId);
        return Promise.resolve();
      },
    },
  });
  return {
    guard,
    quotas,
    preempted,
    setNow: (n: number): void => {
      now = n;
    },
    setValue: (n: number | undefined): void => {
      value = n;
    },
    setTraffic: (v: boolean): void => {
      traffic = v;
    },
    setLeases: (v: GuardLease[]): void => {
      leases = v;
    },
    setFail: (v: boolean): void => {
      fail = v;
    },
    setProbe: (v: number | undefined): void => {
      probeValue = v;
    },
    wake: (): number => wake,
    probes: (): number => probes,
  };
}
async function seed(f: ReturnType<typeof fixture>): Promise<void> {
  f.setValue(100);
  for (let i = 0; i < 3; i++) await f.guard.tick();
}
async function sample(f: ReturnType<typeof fixture>, t: number, n: number): Promise<void> {
  f.setNow(t);
  f.setValue(n);
  await f.guard.tick();
}

test("starts open synchronously and reconciles with no samples", async () => {
  const f = fixture();
  expect(f.guard.band()).toBe("open");
  await f.guard.tick();
  await f.guard.tick();
  expect(f.quotas).toEqual([400]);
  expect(f.wake()).toBe(0);
});
test("no baseline makes no band decision", async () => {
  const f = fixture();
  await sample(f, 1, 10);
  expect(f.guard.band()).toBe("open");
});
test("open moves to throttled and halves quota", async () => {
  const f = fixture();
  await seed(f);
  await sample(f, 61000, 90);
  expect(f.guard.band()).toBe("throttled");
  expect(f.quotas).toEqual([400, 200]);
  expect(f.wake()).toBe(1);
  expect(sliceQuotaArgv(200).at(-1)).toBe("CPUQuota=200%");
});
test("worsening to closed is immediate", async () => {
  const f = fixture();
  await seed(f);
  await sample(f, 61000, 80);
  expect(f.guard.band()).toBe("closed");
});
test("hysteresis boundaries retain and recover", () => {
  expect(nextBand("throttled", 0.93, thresholds)).toBe("throttled");
  expect(nextBand("throttled", 0.94, thresholds)).toBe("open");
  expect(nextBand("closed", 0.86, thresholds)).toBe("closed");
  expect(nextBand("closed", 0.87, thresholds)).toBe("throttled");
  expect(nextBand("closed", 0.93, thresholds)).toBe("throttled");
  expect(nextBand("closed", 0.95, thresholds)).toBe("open");
});
test("reopening restores quota", async () => {
  const f = fixture();
  await seed(f);
  await sample(f, 61000, 90);
  await sample(f, 122000, 94);
  expect(f.guard.band()).toBe("open");
  expect(sliceQuotaArgv(f.quotas.at(-1) ?? 0).at(-1)).toBe("CPUQuota=400%");
});
test("preempt only eligible leases at 120 seconds", async () => {
  const f = fixture();
  await seed(f);
  f.setLeases([leaseA, { leaseId: "b", client: "c", preemptible: false }]);
  await sample(f, 61000, 80);
  await sample(f, 180000, 80);
  expect(f.preempted).toEqual([]);
  await sample(f, 181000, 80);
  expect(f.preempted).toEqual(["a"]);
});
test("no samples prevents late preemption", async () => {
  const f = fixture();
  await seed(f);
  f.setLeases([leaseA]);
  await sample(f, 61000, 80);
  f.setValue(undefined);
  f.setNow(200000);
  await f.guard.tick();
  expect(f.preempted).toEqual([]);
});
test("idle probe under a lease observes interval", async () => {
  const f = fixture();
  f.setTraffic(false);
  f.setLeases([leaseA]);
  await f.guard.tick();
  await f.guard.tick();
  expect(f.probes()).toBe(1);
  f.setNow(15000);
  await f.guard.tick();
  expect(f.probes()).toBe(2);
});
test("zero-lease probes build the reference and then stop on an idle host", async () => {
  const f = fixture();
  f.setTraffic(false);
  f.setProbe(100);
  for (const now of [0, 15000, 30000, 45000, 60000]) {
    f.setNow(now);
    await f.guard.tick();
  }
  expect(f.probes()).toBe(3);
  f.setLeases([leaseA]);
  f.setProbe(80);
  f.setNow(106000);
  await f.guard.tick();
  expect(f.probes()).toBe(4);
  expect(f.guard.band()).toBe("closed");
});
test("a probe in the first zero-lease tick after a lease does not enter the reference", async () => {
  const f = fixture();
  f.setTraffic(false);
  f.setProbe(100);
  f.setLeases([leaseA]);
  await f.guard.tick();
  f.setLeases([]);
  for (const now of [15000, 30000, 45000, 60000, 75000]) {
    f.setNow(now);
    await f.guard.tick();
  }
  expect(f.probes()).toBe(5);
});
test("traffic prevents probe", async () => {
  const f = fixture();
  f.setLeases([{ leaseId: "a", client: "c", preemptible: true }]);
  await f.guard.tick();
  expect(f.probes()).toBe(0);
});
test("failed quota retries even without samples", async () => {
  const f = fixture();
  f.setFail(true);
  await f.guard.tick();
  f.setFail(false);
  await f.guard.tick();
  expect(f.quotas).toEqual([400, 400]);
});
test("disabled throttle never sets quota", async () => {
  const f = fixture(false);
  await seed(f);
  await sample(f, 61000, 80);
  await f.guard.stop();
  expect(f.quotas).toEqual([]);
});
test("stop restores quota once", async () => {
  const f = fixture();
  await seed(f);
  await sample(f, 61000, 80);
  await f.guard.stop();
  await f.guard.stop();
  expect(f.quotas).toEqual([400, 200, 400]);
});
test("probe values report valid source", async () => {
  const f = fixture();
  await seed(f);
  expect(f.guard.probes()).toEqual([{ workload: "work", value: 100, ok: true }]);
});
test("defaults are DEC-4", () => {
  const { settings } = resolveSandboxBlock(
    {
      enabled: true,
      cellRoot: "/tmp/guard-fixture",
      leaseDatabasePath: "/tmp/guard-fixture/leases.sqlite",
      execTokenKeyFile: "/tmp/guard-fixture/exec.key",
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
    },
    [],
  );
  expect(settings.enabled).toBe(true);
  if (!settings.enabled) throw new Error("invalid settings");
  expect(settings.guard).toMatchObject({
    windowS: 60,
    openAtOrAbove: 0.92,
    closedBelow: 0.85,
    preemptAfterS: 120,
    probe: { tokens: 32 },
  });
});
test("the zero-lease reference survives a long closed period", async () => {
  const f = fixture();
  await seed(f);
  f.setLeases([leaseA]);
  await sample(f, 61000, 80);
  await sample(f, 1900000, 80);
  await sample(f, 1961000, 100);
  expect(f.guard.band()).toBe("open");
});
test("a sparse zero-lease sample keeps the newest reference samples", async () => {
  const f = fixture();
  await seed(f);
  f.setLeases([leaseA]);
  await sample(f, 61000, 50);
  expect(f.guard.band()).toBe("closed");
  // Two zero-lease ticks more than thirty minutes after the seed; only the second is a reference.
  f.setLeases([]);
  await sample(f, 1900000, 100);
  await sample(f, 1905000, 100);
  f.setLeases([leaseA]);
  await sample(f, 1970000, 50);
  expect(f.guard.band()).toBe("closed");
  expect(f.guard.probes().filter((p) => p.workload.startsWith("guard:"))).toEqual([]);
});
test("closed recovery and reentry reset preemption clock", async () => {
  const f = fixture();
  await seed(f);
  f.setLeases([leaseA]);
  await sample(f, 61000, 80);
  await sample(f, 122000, 100);
  await sample(f, 183000, 80);
  await sample(f, 242000, 80);
  expect(f.preempted).toEqual([]);
  await sample(f, 303000, 80);
  expect(f.preempted).toEqual(["a"]);
});
test("failed restore retries when samples expire", async () => {
  const f = fixture();
  await seed(f);
  await sample(f, 61000, 80);
  f.setFail(true);
  await sample(f, 122000, 100);
  f.setFail(false);
  f.setValue(undefined);
  f.setNow(183000);
  await f.guard.tick();
  expect(f.quotas).toEqual([400, 200, 400, 400]);
});
test("stop waits for a pending tick", async () => {
  let finish: ((value: { samples: []; traffic: boolean }) => void) | undefined;
  let stopped = false;
  const guard = createDecodeGuard({
    thresholds,
    cpuQuotaPct: 400,
    throttleEnabled: false,
    observe: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    probe: () => Promise.resolve(undefined),
    setQuota: () => Promise.resolve(true),
    nowMs: () => 0,
    schedule: () => (): void => {
      return;
    },
  });
  const tick = guard.tick();
  await Promise.resolve();
  const stop = guard.stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  expect(stopped).toBe(false);
  if (finish === undefined) throw new Error("observation not started");
  finish({ samples: [], traffic: true });
  await tick;
  await stop;
  expect(stopped).toBe(true);
});

// Kills: min-baseline
test("two baseline samples cannot decide a band", async () => {
  const f = fixture();
  await sample(f, 0, 100);
  await sample(f, 61000, 10);
  expect(f.guard.band()).toBe("open");
  expect(f.wake()).toBe(0);
});

// Kills: baseline-tag
test("samples taken while a lease is active never enter the reference", async () => {
  const f = fixture();
  await seed(f);
  f.setLeases([leaseA]);
  await sample(f, 61000, 80);
  for (let i = 0; i < 12; i++) await sample(f, 122000, 80);
  for (let i = 0; i < 4; i++) await sample(f, 122000, 200);
  await sample(f, 183000, 95);
  expect(f.guard.band()).toBe("open");
});

// Kills: leases-throw
test("unreadable leases never probe or preempt", async () => {
  let now = 0;
  let value = 100;
  let probes = 0;
  let preemptions = 0;
  let readable = true;
  let observeTraffic = true;
  const guard = createDecodeGuard({
    thresholds,
    cpuQuotaPct: 400,
    throttleEnabled: false,
    observe: () =>
      Promise.resolve({ samples: [{ source: "work", decodeTps: value }], traffic: observeTraffic }),
    probe: () => {
      probes++;
      return Promise.resolve(undefined);
    },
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
      active: () => (readable ? Promise.resolve([]) : Promise.reject(new Error("unavailable"))),
      preempt: () => {
        preemptions++;
        return Promise.resolve();
      },
    },
  });
  observeTraffic = true;
  for (let i = 0; i < 3; i++) await guard.tick();
  observeTraffic = false;
  readable = false;
  now = 61000;
  value = 80;
  await guard.tick();
  now = 181000;
  await guard.tick();
  expect(guard.band()).toBe("closed");
  expect(probes).toBe(0);
  expect(preemptions).toBe(0);
});

// Kills: zero-throttle
test("one percent quota remains positive when closed", async () => {
  let now = 0;
  let value = 100;
  const quotas: number[] = [];
  const guard = createDecodeGuard({
    thresholds,
    cpuQuotaPct: 1,
    throttleEnabled: true,
    observe: () =>
      Promise.resolve({ samples: [{ source: "work", decodeTps: value }], traffic: true }),
    probe: () => Promise.resolve(undefined),
    setQuota: (n) => {
      quotas.push(n);
      return Promise.resolve(true);
    },
    nowMs: () => now,
  });
  for (let i = 0; i < 3; i++) await guard.tick();
  now = 61000;
  value = 80;
  await guard.tick();
  expect(guard.band()).toBe("closed");
  expect(quotas).toEqual([1]);
});

// Kills: unknown-restore
test("stop restores even before a quota has been applied", async () => {
  const f = fixture();
  await f.guard.stop();
  expect(f.quotas).toEqual([400]);
});

// Kills: probe-sample
test("probe measurements drive a band decision", async () => {
  let now = 0;
  let value = 100;
  let leases: GuardLease[] = [];
  const guard = createDecodeGuard({
    thresholds,
    cpuQuotaPct: 400,
    throttleEnabled: false,
    observe: () => Promise.resolve({ samples: [], traffic: false }),
    probe: () => Promise.resolve(value),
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
      active: () => Promise.resolve(leases),
      preempt: () => Promise.resolve(),
    },
  });
  for (now = 0; now <= 30000; now += 15000) await guard.tick();
  leases = [leaseA];
  now = 91000;
  value = 80;
  await guard.tick();
  expect(guard.band()).toBe("closed");
  expect(guard.probes()).toEqual([{ workload: "decode-probe", value: 80, ok: false }]);
});

// Kills: quantile, median, minimum-source, sample-cap
test("ratio uses p90, window median, minimum source, and bounded samples", async () => {
  async function decide(
    baseline: { source: string; decodeTps: number }[],
    window: { source: string; decodeTps: number }[],
  ): Promise<string> {
    let now = 0;
    let samples = baseline;
    let leases: GuardLease[] = [];
    const guard = createDecodeGuard({
      thresholds,
      cpuQuotaPct: 400,
      throttleEnabled: false,
      observe: () => Promise.resolve({ samples, traffic: true }),
      probe: () => Promise.resolve(undefined),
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
      leases: { active: () => Promise.resolve(leases), preempt: () => Promise.resolve() },
    });
    await guard.tick();
    now = 61000;
    samples = window;
    leases = [leaseA];
    await guard.tick();
    return guard.band();
  }
  const values = (source: string, numbers: number[]): { source: string; decodeTps: number }[] =>
    numbers.map((decodeTps) => ({ source, decodeTps }));
  expect(await decide(values("a", [100, 100, 200]), values("a", [160]))).toBe("throttled");
  expect(await decide(values("a", [100, 100, 100]), values("a", [80, 80, 100]))).toBe("closed");
  expect(
    await decide(
      [...values("a", [100, 100, 100]), ...values("b", [100, 100, 100])],
      [...values("a", [100]), ...values("b", [80])],
    ),
  ).toBe("closed");
  expect(
    await decide(
      [
        ...values("a", Array(512).fill(200) as number[]),
        ...values("a", Array(512).fill(100) as number[]),
      ],
      values("a", [90]),
    ),
  ).toBe("throttled");
});

// Kills: reference-expiry-under-lease
test("the zero-lease reference outlasts the reference window while leases run", async () => {
  const f = fixture();
  await seed(f);
  f.setLeases([leaseA]);
  for (let now = 60000; now <= 1_860_000; now += 60000) await sample(f, now, 93);
  expect(f.guard.band()).toBe("open");
  await sample(f, 1_960_000, 80);
  expect(f.guard.band()).toBe("closed");
});

// Kills: floor-ignored
test("a minimum decode rate closes the band without a reference and preempts", async () => {
  const f = fixture(true, { work: 80 });
  f.setLeases([leaseA]);
  await sample(f, 0, 50);
  expect(f.guard.band()).toBe("closed");
  expect(f.guard.probes()).toContainEqual({ workload: "work", value: 50, ok: false });
  await sample(f, 120000, 50);
  expect(f.preempted).toEqual(["a"]);
  await sample(f, 181000, 90);
  expect(f.guard.probes()).toContainEqual({ workload: "work", value: 90, ok: true });
});
