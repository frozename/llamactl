import type { SandboxSettings } from "@llamactl/core/config/agent-sandbox-config";

import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ManagedCapacityAudit } from "../../src/residency/target-admission-policy.js";
import type { SandboxServiceFactory } from "../../src/sandbox/service.js";
import type { RunningAgent, StartAgentOptions } from "../../src/server/serve.js";

import { defaultResidencyStorePath } from "../../src/residency/store.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { startManagedAgentServer } from "../../src/server/start-managed-agent.js";
import { parseNodeRun, saveNodeRun } from "../../src/workload/noderun-store.js";
import { defaultWorkloadsDir } from "../../src/workload/store.js";

const nodeName = "pool-wiring-fixture";
const now = 100_000;
const GiB = 1024 ** 3;

function poolSettings(dir: string, memGiB: number): SandboxSettings {
  const { settings } = resolveSandboxBlock(
    {
      enabled: true,
      cellRoot: join(dir, "cell"),
      leaseDatabasePath: join(dir, "leases.sqlite"),
      execTokenKeyFile: join(dir, "exec.key"),
      imageAllowlist: [`registry.example/test@sha256:${"a".repeat(64)}`],
      clients: [{ id: "fixture", tokenHash: "a".repeat(64) }],
      pool: { name: "fixture", slots: 4, memGiB, cpuQuotaPct: 400 },
      admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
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
  return settings;
}

function firstThen(first: SandboxSettings, later: SandboxSettings): () => SandboxSettings {
  let reads = 0;
  return () => (reads++ === 0 ? first : later);
}

function recordingFactory(seen: number[]): SandboxServiceFactory {
  return ({ settings }) => {
    seen.push(settings.pool.memGiB);
    return Promise.reject(new Error("fixture sandbox unavailable"));
  };
}

async function bootstrapAudit(
  sandbox: (dir: string) => Pick<StartAgentOptions, "sandbox" | "sandboxServiceFactory">,
): Promise<ManagedCapacityAudit[]> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-sandbox-pool-wiring-"));
  const env = { DEV_STORAGE: dir, LOCAL_AI_RUNTIME_DIR: join(dir, "runtime") };
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const audit: ManagedCapacityAudit[] = [];
  let running: RunningAgent | undefined;

  try {
    const workloadsDir = join(dir, "workloads");
    expect(defaultWorkloadsDir()).toBe(workloadsDir);
    expect(defaultResidencyStorePath()).toBe(join(dir, "residency", "operations.sqlite"));
    saveNodeRun(
      parseNodeRun(`
apiVersion: llamactl/v1
kind: NodeRun
metadata: { name: ${nodeName} }
spec: { node: ${nodeName}, budget: { memoryGiB: 36 } }
`),
      workloadsDir,
    );
    running = await startManagedAgentServer(
      {
        bindHost: "127.0.0.1",
        port: 0,
        advertiseMdns: false,
        tokenHash: "b".repeat(64),
        ...sandbox(dir),
      },
      nodeName,
      {
        nowMs: () => now,
        readCapacity: () => ({
          source: "linux-procfs",
          observedAtMs: now,
          physicalBytes: 64 * GiB,
          availableBytes: 56 * GiB,
          scope: { kind: "host-physical" },
          pressure: "normal",
          swapUsedBytes: 0,
        }),
        onCapacityAudit(entry): void {
          audit.push(entry);
        },
      },
    );
    return audit;
  } finally {
    try {
      await running?.stop();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function bootstrapCeiling(audit: readonly ManagedCapacityAudit[]): number | undefined {
  return audit.find(({ phase }) => phase === "bootstrap")?.ledgerCeilingGiB;
}

// Kills: pool-wiring
test("managed agent bootstrap reserves the enabled sandbox pool from the ledger ceiling", async () => {
  const audit = await bootstrapAudit((dir) => {
    const settings = poolSettings(dir, 24);
    return {
      sandbox: (): SandboxSettings => settings,
      sandboxServiceFactory: recordingFactory([]),
    };
  });
  expect(audit).toContainEqual({
    nodeName,
    phase: "bootstrap",
    ledgerCeilingGiB: 12,
    launchHeadroomGiB: 40,
  });
});

test("the carve-out and the sandbox service share one startup read of the pool", async () => {
  const seen: number[] = [];
  const audit = await bootstrapAudit((dir) => ({
    sandbox: firstThen(poolSettings(dir, 24), poolSettings(dir, 8)),
    sandboxServiceFactory: recordingFactory(seen),
  }));
  expect(bootstrapCeiling(audit)).toBe(12);
  expect(seen).toEqual([24]);
});

test("a sandbox disabled at the startup read stays stopped after a later enable", async () => {
  const seen: number[] = [];
  const audit = await bootstrapAudit((dir) => ({
    sandbox: firstThen({ enabled: false }, poolSettings(dir, 24)),
    sandboxServiceFactory: recordingFactory(seen),
  }));
  expect(bootstrapCeiling(audit)).toBe(36);
  expect(seen).toEqual([]);
});
