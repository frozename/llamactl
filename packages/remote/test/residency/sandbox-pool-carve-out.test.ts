import type { ManagedCapacitySample } from "@llamactl/core/resources/managed-capacity";

import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ManagedLaunchRequest } from "../../src/residency/managed-launch-admission.js";

import {
  type ManagedCapacityAudit,
  type NodeManagedAdmissionOptions,
  openNodeManagedAdmission,
} from "../../src/residency/target-admission-policy.js";
import { mkdirSync, mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { sandboxPoolCarveOutGiB } from "../../src/sandbox/pool-carve-out.js";
import { pinModelHostStartup } from "../../src/server/modelhost.js";
import { parseModelHost, saveModelHost } from "../../src/workload/modelhost-store.js";
import { parseNodeRun, saveNodeRun } from "../../src/workload/noderun-store.js";

const nodeName = "fixture-owner";
const now = 100_000;
const GiB = 1024 ** 3;
const replacement = "fixture-model";
const launchReached = { ran: false, detail: "fixture launch reached" } as const;

function localCapacity(scope: ManagedCapacitySample["scope"]): ManagedCapacitySample {
  return {
    source: "linux-procfs",
    observedAtMs: now,
    physicalBytes: 64 * GiB,
    availableBytes: 56 * GiB,
    scope,
    pressure: "normal",
    swapUsedBytes: 0,
  };
}

async function withOwner(
  options: Omit<NodeManagedAdmissionOptions, "nodeName" | "workloadsDir" | "nowMs">,
  configuredBudget: number | undefined,
  run: (
    owner: Awaited<ReturnType<typeof openNodeManagedAdmission>>,
    root: string,
  ) => Promise<void> | void,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "llamactl-pool-owner-"));
  const env = {
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMA_CPP_USE_TUNED_ARGS: "false",
    DEV_STORAGE: root,
  };
  const old = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  let owner: Awaited<ReturnType<typeof openNodeManagedAdmission>> | undefined;
  try {
    mkdirSync(env.LLAMA_CPP_MODELS);
    saveNodeRun(
      parseNodeRun(`
apiVersion: llamactl/v1
kind: NodeRun
metadata: { name: ${nodeName} }
spec:
  node: ${nodeName}
  ${configuredBudget === undefined ? "" : `budget: { memoryGiB: ${String(configuredBudget)} }`}
`),
      root,
    );
    owner = await openNodeManagedAdmission({
      ...options,
      nodeName,
      workloadsDir: root,
      nowMs: () => now,
    });
    await run(owner, root);
  } finally {
    owner?.authority.close();
    for (const [key, value] of old) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function modelHostRequest(root: string, expectedGiB: number): ManagedLaunchRequest {
  const manifest = parseModelHost(`
apiVersion: llamactl/v1
kind: ModelHost
metadata: { name: ${replacement} }
spec:
  node: ${nodeName}
  engine: llamacpp
  binary: /usr/bin/false
  endpoint: { host: "127.0.0.1", port: 19095 }
  hostedModels: [{ rel: exact.gguf }]
  resources: { expectedMemoryGiB: ${String(expectedGiB)} }
`);
  saveModelHost(manifest, root);
  const pinned = pinModelHostStartup(manifest);
  return {
    kind: manifest.kind,
    runtimeKey: replacement,
    launch: { manifest },
    effectiveSpecDigest: pinned.effectiveSpecDigest,
    effectiveLaunch: pinned.effectiveLaunch,
  };
}

test.each([
  ["omitted", {}, 24, 40, launchReached, 1],
  ["zero", { sandboxPoolGiB: 0 }, 24, 40, launchReached, 1],
  [
    "24 GiB",
    { sandboxPoolGiB: 24 },
    24,
    16,
    { ran: false, detail: "ManagedCapacity: LedgerCeilingExceeded" },
    0,
  ],
  ["24 GiB with a smaller launch", { sandboxPoolGiB: 24 }, 12, 16, launchReached, 1],
] as const)(
  "pool %s applies to the ledger ceiling while launch headroom stays at 40 GiB",
  async (_label, options, requested, ledgerCeilingGiB, outcome, starts) => {
    const audit: ManagedCapacityAudit[] = [];
    // Tighten the cgroup limit after reservation so the launch boundary must recheck it.
    const readCapacity = (): ManagedCapacitySample =>
      localCapacity(
        audit.some(({ phase }) => phase === "reservation")
          ? { kind: "cgroup-v2", limitBytes: 40 * GiB, availableBytes: 40 * GiB }
          : { kind: "host-physical" },
      );
    const start = mock(() => Promise.resolve(launchReached));
    await withOwner(
      {
        ...options,
        readCapacity,
        onCapacityAudit: (entry) => {
          audit.push(entry);
        },
      },
      undefined,
      async ({ admission }, root) => {
        expect(
          await admission.run(
            modelHostRequest(root, requested),
            new AbortController().signal,
            start,
          ),
        ).toEqual(outcome);
        expect(start).toHaveBeenCalledTimes(starts);
        expect(audit.filter(({ phase }) => phase === "launch")).toEqual([
          {
            nodeName,
            phase: "launch",
            ledgerCeilingGiB,
            launchHeadroomGiB: 40,
            requiredHeadroomGiB: requested,
            ledgerHeldGiB: requested,
            ...(starts === 0 ? { refusal: "ManagedCapacity: LedgerCeilingExceeded" } : {}),
          },
        ]);
      },
    );
  },
);

test.each([
  [48, 0],
  [50, -2],
])(
  "a %d GiB pool refuses activation with no ledger headroom",
  async (sandboxPoolGiB, ledgerCeilingGiB) => {
    const audit: ManagedCapacityAudit[] = [];
    await withOwner(
      {
        sandboxPoolGiB,
        readCapacity: () => localCapacity({ kind: "host-physical" }),
        onCapacityAudit: (entry) => {
          audit.push(entry);
        },
      },
      undefined,
      ({ verifyActivation }) => {
        expect(verifyActivation()).toBe("ManagedCapacity: NoMemoryHeadroom");
        expect(audit).toEqual([
          {
            nodeName,
            phase: "bootstrap",
            ledgerCeilingGiB,
            launchHeadroomGiB: 40,
            refusal: "ManagedCapacity: NoMemoryHeadroom",
          },
        ]);
      },
    );
  },
);

const darwinBreakdown = {
  mode: "reclaimable",
  complete: true,
  pageSizeBytes: 16_384,
  observedPages: {
    free: 3_276_800,
    speculative: 1_024,
    purgeable: 2_048,
    inactive: 131_072,
    fileBacked: 65_536,
  },
  countedPages: {
    free: 3_276_800,
    speculative: 1_024,
    purgeable: 2_048,
    fileBackedInactive: 65_536,
  },
} as const;

test.each([
  ["omitted", undefined, 48, undefined],
  ["24 GiB", 24, 24, undefined],
  ["48 GiB", 48, 0, "ManagedCapacity: NoMemoryHeadroom"],
] as const)(
  "a %s pool keeps the Darwin availability breakdown on the capacity audit",
  async (_label, sandboxPoolGiB, ledgerCeilingGiB, refusal) => {
    const audit: ManagedCapacityAudit[] = [];
    await withOwner(
      {
        ...(sandboxPoolGiB === undefined ? {} : { sandboxPoolGiB }),
        readCapacity: () => ({
          ...localCapacity({ kind: "host-physical" }),
          source: "darwin-vm",
          darwinAvailability: darwinBreakdown,
        }),
        onCapacityAudit: (entry) => {
          audit.push(entry);
        },
      },
      undefined,
      ({ verifyActivation }) => {
        expect(verifyActivation()).toBe(refusal);
        expect(audit).toEqual([
          {
            nodeName,
            phase: "bootstrap",
            ledgerCeilingGiB,
            launchHeadroomGiB: 40,
            ...(refusal === undefined ? {} : { refusal }),
            darwinAvailability: darwinBreakdown,
          },
        ]);
      },
    );
  },
);

test("the native wake limits expose the reduced ceiling and unchanged launch headroom", async () => {
  await withOwner(
    { sandboxPoolGiB: 24, readCapacity: () => localCapacity({ kind: "host-physical" }) },
    undefined,
    (owner) => {
      expect(owner.readNativeWakeLimits()).toMatchObject({
        ledgerCeilingGiB: 24,
        launchHeadroomGiB: 40,
      });
    },
  );
});

test.each([
  ["explicit", 30, 24, 6],
  ["verified", undefined, 24, 24],
  ["explicit exhausted", 24, 24, null],
  ["verified exhausted", undefined, 49, null],
] as const)(
  "the %s local budget is reduced or becomes unknown",
  async (_label, configured, sandboxPoolGiB, budget) => {
    await withOwner(
      {
        sandboxPoolGiB,
        verifiedCapacity: () => ({ nodeName, memBytes: 64 * GiB, observedAtMs: now }),
      },
      configured,
      ({ admission, verifyActivation }) => {
        const status = admission.readStatus?.();
        expect(status?.budgetGiB).toBe(budget);
        expect(verifyActivation()).toBe(budget === null ? "BudgetUnknown" : undefined);
      },
    );
  },
);

test.each([
  ["NaN", NaN],
  ["negative", -1],
  ["infinite", Infinity],
] as const)("the %s pool refuses owner initialization", async (_label, sandboxPoolGiB) => {
  const result: unknown = await withOwner({ sandboxPoolGiB }, undefined, () => {
    throw new Error("invalid pool accepted");
  }).catch((error: unknown) => error);
  expect(result).toEqual(new Error("SandboxPoolInvalid"));
});

test("an enabled resolved sandbox block supplies the startup pool memory", () => {
  const { settings } = resolveSandboxBlock(
    {
      enabled: true,
      cellRoot: "/fixture/cell",
      leaseDatabasePath: "/fixture/state/leases.sqlite",
      execTokenKeyFile: "/fixture/keys/exec",
      imageAllowlist: [`registry.example/test@sha256:${"a".repeat(64)}`],
      clients: [{ id: "fixture", tokenHash: "a".repeat(64) }],
      pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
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
  expect(sandboxPoolCarveOutGiB(settings)).toBe(24);
});
