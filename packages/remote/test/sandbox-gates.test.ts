import type { IsolationBackend } from "@cell/executor";

import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../src/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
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

async function checkGate(
  override: Partial<MeasuredDeps>,
  reason: RefusalReason,
  useDefaults = false,
  offerRejects = false,
): Promise<Awaited<ReturnType<typeof client.offer>> | undefined> {
  const root = mkdtempSync(join(tmpdir(), "llamactl-sandbox-gates-"));
  try {
    const settings = fixtureSettings(root, useDefaults);
    writeFileSync(settings.execTokenKeyFile, randomBytes(32), { mode: 0o600 });
    const service = await createSandboxService({
      settings,
      liveSettings: () => settings,
      liveClients: () => settings.clients,
      nodeName: "fixture-node",
      platform: "linux",
      backends: [backend],
      hostFacts: createMeasuredHostFacts({ ...healthy, ...override }),
      listContainerNames: () => [],
      epochSeconds: () => 100,
    });
    const restore = publishSandboxService(service.service);
    try {
      expect(await client.acquire(acquire)).toEqual({ ok: false, reason, detail: reason });
      if (offerRejects) {
        let rejected = false;
        try {
          await client.offer(undefined);
        } catch {
          rejected = true;
        }
        expect(rejected).toBe(true);
        return undefined;
      }
      return await client.offer(undefined);
    } finally {
      restore();
      await service.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test.each([
  [
    "memory below reserve after charging class",
    "HostMemoryHeadroomLow",
    {
      readMeminfo: (): string => healthy.readMeminfo().replace("33554432", "10485760"),
    },
    false,
  ],
  ["load above ceiling", "LoadHigh", { loadavg: (): number[] => [5, 0, 0] }, false],
  [
    "swap above ceiling",
    "SwapHigh",
    {
      readMeminfo: (): string => healthy.readMeminfo().replace("SwapFree: 400", "SwapFree: 200"),
    },
    false,
  ],
  [
    "half a GiB free",
    "DiskLow",
    { statfs: (): FixtureStatfs => ({ ...healthy.statfs(""), bavail: 131_072 }) },
    false,
  ],
  [
    "inode floor reached before guard",
    "InodesLow",
    {
      statfs: (): FixtureStatfs => ({ ...healthy.statfs(""), ffree: 8 }),
    },
    false,
  ],
  ["unknown meminfo", "HostMemoryHeadroomLow", { readMeminfo: (): string => "" }, false],
  [
    "a failed models statfs",
    "DiskLow",
    {
      statfs: (path: string): FixtureStatfs => {
        if (path === "/fixture/models") throw new Error("models mount unavailable");
        return healthy.statfs(path);
      },
    },
    false,
  ],
  // A darwin report cannot advertise the linux-only catalogue; the offer is unrepresentable.
  ["darwin facts", "HostMemoryHeadroomLow", { platform: "darwin" }, true],
] satisfies readonly [string, RefusalReason, Partial<MeasuredDeps>, boolean][])(
  "sandbox refuses %s",
  async (_label, reason, override, offerRejects) => {
    await checkGate(override, reason, false, offerRejects);
  },
);

test("healthy facts satisfy the strict disk pick and reach the default closed guard", async () => {
  const offer = await checkGate({}, "InferenceGuardClosed");
  expect(offer?.host).toEqual({
    load1: 1,
    swapPct: 0,
    swapTrend: "steady",
    freeDiskGiB: 100,
    freeInodesPct: 50,
  });
  expect(offer?.guard).toEqual({ state: "closed", probes: [] });
});

test("priority zero is refused by a throttled guard even with healthy host facts", async () => {
  const offer = await checkGate({ guardBand: () => "throttled" }, "InferenceGuardClosed");
  expect(offer?.guard).toEqual({ state: "throttled", probes: [] });
});

test("the default disk floor refuses 10 GiB when the operator omits it", async () => {
  await checkGate(
    { statfs: (): FixtureStatfs => ({ ...healthy.statfs(""), bavail: 2_621_440 }) },
    "DiskLow",
    true,
  );
});

test("the default inode floor refuses 4% when the operator omits it", async () => {
  await checkGate(
    { statfs: (): FixtureStatfs => ({ ...healthy.statfs(""), ffree: 4 }) },
    "InodesLow",
    true,
  );
});

test("an explicit disk floor overrides the default", async () => {
  await checkGate(
    { statfs: (): FixtureStatfs => ({ ...healthy.statfs(""), bavail: 2_621_440 }) },
    "InferenceGuardClosed",
  );
});
