import type { IsolationBackend } from "@cell/executor";

import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../src/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import {
  createDecodeGuard,
  GUARD_BLIND_TICKS,
  GUARD_SAMPLE_INTERVAL_MS,
  type GuardPorts,
} from "../src/sandbox/decode-guard.js";
import { createGuardLeases } from "../src/sandbox/guard-leases.js";
import { createMeasuredHostFacts } from "../src/sandbox/host-facts.js";
import { createSandboxService } from "../src/sandbox/node.js";
import { publishSandboxService } from "../src/sandbox/procedures.js";
import { hashToken } from "../src/server/auth.js";

const backend: IsolationBackend = {
  flavour: "linux-container",
  probe: () => Promise.resolve({ available: true, detail: "fake" }),
  hasUnfinishedWorkspacePublish: () => Promise.resolve(false),
  createWorkspace: () => Promise.reject(new Error("unexpected workspace allocation")),
  createLease: () => Promise.reject(new Error("unexpected lease allocation")),
};

const claims = { clientId: "ci", priorityCap: 2, maintenance: false };
const client = router.createCaller({ sandboxClaims: claims }).sandbox;
type RefusalReason = Extract<Awaited<ReturnType<typeof client.acquire>>, { ok: false }>["reason"];
const acquire = {
  client: "ci",
  kind: "check",
  class: "check-standard",
  tag: "fixture",
  ttlS: 60,
  priority: 0,
  preemptible: true,
  requirements: { bun: "1.4.3" },
  waitMs: 0,
};

function fixtureSettings(
  root: string,
  useDefaults: boolean,
): Extract<ReturnType<typeof resolveSandboxBlock>["settings"], { enabled: true }> {
  const { settings } = resolveSandboxBlock(
    {
      enabled: true,
      cellRoot: root,
      imageAllowlist: [`registry.example/test@sha256:${"a".repeat(64)}`],
      leaseDatabasePath: join(root, "leases.sqlite"),
      execTokenKeyFile: join(root, "exec.key"),
      pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
      admission: {
        hostMemoryReserveGiB: 8,
        maxLoad1: 4,
        maxSwapPct: 25,
        activeLeaseLimit: 4,
        ...(useDefaults ? {} : { minDiskGiB: 1, minInodesPct: 10 }),
      },
      clients: [
        {
          id: claims.clientId,
          tokenHash: hashToken("fixture"),
          priorityCap: claims.priorityCap,
          maintenance: claims.maintenance,
        },
      ],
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
  if (!settings.enabled) throw new Error("invalid fixture settings");
  return settings;
}

type MeasuredDeps = Parameters<typeof createMeasuredHostFacts>[0];
type FixtureStatfs = ReturnType<NonNullable<MeasuredDeps["statfs"]>>;

const healthy = {
  platform: "linux",
  diskPaths: ["/fixture/root", "/fixture/models"],
  readMeminfo: (): string => "MemAvailable: 33554432 kB\nSwapTotal: 400 kB\nSwapFree: 400 kB\n",
  loadavg: (): number[] => [1, 1, 1],
  statfs: (_path: string): FixtureStatfs => ({
    bsize: 4096,
    bavail: 26_214_400,
    files: 100,
    ffree: 50,
  }),
  nowMs: (): number => 1000,
} satisfies MeasuredDeps;

async function withService(
  fn: (settings: ReturnType<typeof fixtureSettings>, root: string) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "guard-wiring-"));
  try {
    const settings = fixtureSettings(root, false);
    writeFileSync(settings.execTokenKeyFile, randomBytes(32), { mode: 0o600 });
    await fn(settings, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
test("closed guard reaches InferenceGuardClosed and guardProbes in offer", async () => {
  await withService(async (settings) => {
    let now = 0;
    let value = 100;
    const guard = createDecodeGuard({
      thresholds: settings.guard,
      cpuQuotaPct: 400,
      throttleEnabled: false,
      observe: () =>
        Promise.resolve({ samples: [{ source: "work", decodeTps: value }], traffic: true }),
      probe: () => Promise.resolve(undefined),
      setQuota: () => Promise.resolve(true),
      nowMs: () => now,
      schedule: () => (): void => {
        return;
      },
    });
    const service = await createSandboxService({
      settings,
      liveSettings: () => settings,
      liveClients: () => settings.clients,
      nodeName: "fixture-node",
      platform: "linux",
      backends: [backend],
      hostFacts: createMeasuredHostFacts({
        ...healthy,
        guardBand: () => guard.band(),
        guardProbes: () => guard.probes(),
      }),
      guard,
      listContainerNames: () => [],
      epochSeconds: () => 100,
    });
    const restore = publishSandboxService(service.service);
    try {
      for (let i = 0; i < 3; i++) await guard.tick();
      now = 61000;
      value = 80;
      await guard.tick();
      expect(await client.acquire(acquire)).toMatchObject({
        ok: false,
        reason: "InferenceGuardClosed",
      });
      const offer = await client.offer(undefined);
      expect(offer.guard).toEqual({
        state: "closed",
        probes: [{ workload: "work", value: 80, ok: false }],
      });
    } finally {
      restore();
      await service.close();
    }
  });
});
test("a guard without a measurement under a lease reports throttled and why in the offer", async () => {
  await withService(async (settings) => {
    let now = 0;
    const guard = createDecodeGuard({
      thresholds: settings.guard,
      cpuQuotaPct: 400,
      throttleEnabled: false,
      observe: () => Promise.resolve({ samples: [], traffic: true }),
      probe: () => Promise.resolve(undefined),
      setQuota: () => Promise.resolve(true),
      nowMs: () => now,
      schedule: () => (): void => {
        return;
      },
    });
    const service = await createSandboxService({
      settings,
      liveSettings: () => settings,
      liveClients: () => settings.clients,
      nodeName: "fixture-node",
      platform: "linux",
      backends: [backend],
      hostFacts: createMeasuredHostFacts({
        ...healthy,
        guardBand: () => guard.band(),
        guardProbes: () => guard.probes(),
      }),
      guard: {
        start: (ports) => {
          guard.start({
            ...ports,
            leases: {
              active: () => Promise.resolve([{ leaseId: "a", client: "ci", preemptible: true }]),
              preempt: () => Promise.resolve(),
            },
          });
        },
        stop: () => guard.stop(),
      },
      listContainerNames: () => [],
      epochSeconds: () => 100,
    });
    const restore = publishSandboxService(service.service);
    try {
      for (let i = 0; i < GUARD_BLIND_TICKS; i++) {
        await guard.tick();
        now += GUARD_SAMPLE_INTERVAL_MS;
      }
      expect(await client.acquire(acquire)).toMatchObject({
        ok: false,
        reason: "InferenceGuardClosed",
      });
      const offer = await client.offer(undefined);
      expect(offer.guard.state).toBe("throttled");
      expect(offer.guard.probes).toContainEqual({
        workload: "guard:blind:no-reference",
        value: GUARD_BLIND_TICKS,
        ok: false,
      });
    } finally {
      restore();
      await service.close();
    }
  });
});
test("injected handle starts and stops", async () => {
  await withService(async (settings) => {
    let ports: GuardPorts | undefined;
    let stopped = false;
    const service = await createSandboxService({
      settings,
      liveSettings: () => settings,
      liveClients: () => settings.clients,
      nodeName: "fixture-node",
      platform: "linux",
      backends: [backend],
      hostFacts: createMeasuredHostFacts(healthy),
      guard: {
        start: (value) => {
          ports = value;
        },
        stop: () => {
          stopped = true;
          return Promise.resolve();
        },
      },
      listContainerNames: () => [],
    });
    expect(ports).toBeDefined();
    ports?.wake();
    await service.close();
    expect(stopped).toBe(true);
  });
});
test("createGuardLeases preempts through the in-process preempt, never release", async () => {
  const listCalls: unknown[] = [];
  const preemptCalls: string[] = [];
  const releaseCalls: unknown[] = [];
  const control = {
    list: (args: unknown) => {
      listCalls.push(args);
      return Promise.resolve({
        ok: true,
        data: [
          { leaseId: "a", client: "ci", preemptible: true, state: "active" },
          { leaseId: "b", client: "ci", preemptible: false, state: "released" },
        ],
      });
    },
    preempt: (leaseId: string) => {
      preemptCalls.push(leaseId);
      return Promise.resolve({ ok: true, data: { preempted: true, state: "preempted" } });
    },
    release: (args: unknown) => {
      releaseCalls.push(args);
      return Promise.reject(new Error("release must not be called"));
    },
  } as unknown as Parameters<typeof createGuardLeases>[0];
  const leases = createGuardLeases(
    control,
    (id, operation) => `${id}:${operation}`,
    () => ["ci"],
  );
  expect(await leases.active()).toEqual([{ leaseId: "a", client: "ci", preemptible: true }]);
  await leases.preempt({ leaseId: "a", client: "ci", preemptible: true });
  expect(listCalls).toEqual([{ bearer: `ci:sandbox.list`, input: {} }]);
  expect(preemptCalls).toEqual(["a"]);
  expect(releaseCalls).toEqual([]);
});
test("preempt treats already-terminal or missing leases as done", async () => {
  for (const state of ["preempted", "expired", "released", "unknown"] as const) {
    const control = {
      preempt: () => Promise.resolve({ ok: true, data: { preempted: false, state } }),
    } as unknown as Parameters<typeof createGuardLeases>[0];
    const leases = createGuardLeases(
      control,
      () => "token",
      () => ["ci"],
    );
    await leases.preempt({ leaseId: "a", client: "ci", preemptible: true });
  }
});
test("preempt surfaces an internal error like release failures did", async () => {
  const control = {
    preempt: () =>
      Promise.resolve({
        ok: false,
        error: { code: "INTERNAL_SERVER_ERROR", message: "x" },
      }),
    release: () => Promise.resolve({ ok: true }),
  } as unknown as Parameters<typeof createGuardLeases>[0];
  const leases = createGuardLeases(
    control,
    () => "token",
    () => ["ci"],
  );
  let failed = false;
  try {
    await leases.preempt({ leaseId: "a", client: "ci", preemptible: true });
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
});
test("preempt surfaces an ineligible still-active lease", async () => {
  const control = {
    preempt: () => Promise.resolve({ ok: true, data: { preempted: false, state: "active" } }),
    release: () => Promise.resolve({ ok: true }),
  } as unknown as Parameters<typeof createGuardLeases>[0];
  const leases = createGuardLeases(
    control,
    () => "token",
    () => ["ci"],
  );
  let failed = false;
  try {
    await leases.preempt({ leaseId: "a", client: "ci", preemptible: true });
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
});
test("list failure propagates", async () => {
  const control = { list: () => Promise.resolve({ ok: false }) } as unknown as Parameters<
    typeof createGuardLeases
  >[0];
  const leases = createGuardLeases(
    control,
    () => "token",
    () => ["ci"],
  );
  let failed = false;
  try {
    await leases.active();
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
});
