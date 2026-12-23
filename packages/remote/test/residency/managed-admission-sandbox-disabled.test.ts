import type { ManagedCapacitySample } from "@llamactl/core/resources/managed-capacity";

import { server } from "@llamactl/core";
import { loadAgentConfig, sandboxConfigReader } from "@llamactl/core/config/agent-config";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ManagedLaunchRequest } from "../../src/residency/managed-launch-admission.js";
import type {
  ManagedCapacityAudit,
  NodeManagedAdmissionOptions,
} from "../../src/residency/target-admission-policy.js";

import { openNodeManagedAdmission } from "../../src/residency/target-admission-policy.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import {
  readStartupSandboxSettings,
  sandboxPoolCarveOutGiB,
} from "../../src/sandbox/pool-carve-out.js";
import { pinModelHostStartup } from "../../src/server/modelhost.js";
import { modelRunStartInvocation } from "../../src/workload/apply.js";
import { parseModelHost, saveModelHost } from "../../src/workload/modelhost-store.js";
import { parseNodeRun, saveNodeRun } from "../../src/workload/noderun-store.js";
import { parseWorkload, saveWorkload } from "../../src/workload/store.js";

const nodeName = "fixture-owner";
const alias = "fixture-alias";
const now = 100_000;
const GiB = 1024 ** 3;
const launchReached = (): Promise<{ ran: false; detail: string }> =>
  Promise.resolve({ ran: false, detail: "fixture launch reached" });

type PoolOptions = { sandboxPoolGiB?: number };
type DecisionTable = { decisions: Record<string, unknown>; audit: ManagedCapacityAudit[] };

function localCapacity(physicalGiB: number, availableGiB: number): ManagedCapacitySample {
  return {
    source: "linux-procfs",
    observedAtMs: now,
    physicalBytes: physicalGiB * GiB,
    availableBytes: availableGiB * GiB,
    scope: { kind: "host-physical" },
    pressure: "normal",
    swapUsedBytes: 0,
  };
}

function modelHostFixture(
  root: string,
  name: string,
  expectedGiB: number,
): { manifest: ReturnType<typeof parseModelHost>; request: ManagedLaunchRequest } {
  const manifest = parseModelHost(`
apiVersion: llamactl/v1
kind: ModelHost
metadata: { name: ${name} }
spec:
  node: ${alias}
  engine: llamacpp
  binary: /usr/bin/false
  endpoint: { host: "127.0.0.1", port: 19095 }
  hostedModels: [{ rel: exact.gguf }]
  resources: { expectedMemoryGiB: ${String(expectedGiB)} }
`);
  saveModelHost(manifest, root);
  const pinned = pinModelHostStartup(manifest);
  return {
    manifest,
    request: {
      kind: "ModelHost",
      runtimeKey: name,
      launch: { manifest },
      effectiveSpecDigest: pinned.effectiveSpecDigest,
      effectiveLaunch: pinned.effectiveLaunch,
    },
  };
}

function modelRunFixture(root: string, name: string, expectedGiB: number): ManagedLaunchRequest {
  const manifest = parseWorkload(`
apiVersion: llamactl/v1
kind: ModelRun
metadata: { name: ${name} }
spec:
  node: ${alias}
  target: { kind: rel, value: exact.gguf }
  binary: /usr/bin/false
  resources: { expectedMemoryGiB: ${String(expectedGiB)} }
`);
  saveWorkload(manifest, root);
  const { workload, ...launch } = modelRunStartInvocation(manifest);
  const prepared = server.prepareManagedServerStart({ ...launch, key: { name: workload } });
  if ("result" in prepared) throw new Error(prepared.result.error);
  return {
    kind: "ModelRun",
    runtimeKey: workload,
    launch,
    effectiveSpecDigest: prepared.effectiveSpecDigest,
    effectiveLaunch: prepared.launch,
  };
}

async function modelHostDecisions(
  root: string,
  options: NodeManagedAdmissionOptions,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const large = modelHostFixture(root, "large-host", 48);
  const small = modelHostFixture(root, "small-host", 12);
  const healthy = localCapacity(64, 64);
  let sample = localCapacity(96, 96);
  const owner = await openNodeManagedAdmission({
    ...options,
    readCapacity: () => sample,
    onCapacityAudit(entry): void {
      options.onCapacityAudit?.(entry);
      // Reservation sees the old ceiling. Recheck after capacity shrinks to 64 GiB.
      if (entry.phase === "reservation" && sample.physicalBytes === 96 * GiB) sample = healthy;
    },
  });
  try {
    const { admission } = owner;
    const ModelHostAtCeiling = await admission.run(large.request, signal, launchReached);
    sample = localCapacity(64, 24);
    const ModelHostHeadroom = await admission.run(small.request, signal, launchReached);
    const ModelHostProfile = admission.preflightProfile?.({
      replacements: ["small-host"],
      victims: [],
      retained: [],
    });
    const ModelHostMissingVictim = admission.preflightProfile?.({
      replacements: ["small-host"],
      victims: ["missing"],
      retained: [],
    });
    const ModelHostDesired = await admission.withDesiredManifest?.(
      small.manifest,
      (owned, budget) => Promise.resolve({ owned, budget }),
    );
    return {
      ModelHostAtCeiling,
      ModelHostHeadroom,
      ModelHostProfile,
      ModelHostMissingVictim,
      ModelHostDesired,
      ModelHostStatus: admission.readStatus?.(),
    };
  } finally {
    owner.authority.close();
  }
}

async function modelRunDecisions(
  root: string,
  options: NodeManagedAdmissionOptions,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const small = modelRunFixture(root, "small-run", 16);
  const large = modelRunFixture(root, "large-run", 50);
  let sampleNodeName = alias;
  const owner = await openNodeManagedAdmission({
    ...options,
    verifiedCapacity: () => ({
      nodeName: sampleNodeName,
      memBytes: 64 * GiB,
      observedAtMs: now,
    }),
  });
  try {
    const { admission } = owner;
    const ModelRunAdmitted = await admission.run(small, signal, launchReached);
    const ModelRunOverBudget = await admission.run(large, signal, launchReached);
    sampleNodeName = "foreign";
    const ModelRunUnverifiedCapacity = await admission.run(small, signal, launchReached);
    return { ModelRunAdmitted, ModelRunOverBudget, ModelRunUnverifiedCapacity };
  } finally {
    owner.authority.close();
  }
}

async function decisionMatrix(pool: PoolOptions): Promise<DecisionTable> {
  const root = mkdtempSync(join(tmpdir(), "llamactl-pool-matrix-"));
  const env = {
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMA_CPP_USE_TUNED_ARGS: "false",
    DEV_STORAGE: root,
  };
  const old = Object.entries(env).map(([name]) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  const audit: ManagedCapacityAudit[] = [];
  try {
    mkdirSync(env.LLAMA_CPP_MODELS);
    writeFileSync(join(env.LLAMA_CPP_MODELS, "exact.gguf"), "GGUF-fixture");
    saveNodeRun(
      parseNodeRun(`
apiVersion: llamactl/v1
kind: NodeRun
metadata: { name: ${nodeName} }
spec:
  node: ${nodeName}
`),
      root,
    );
    const options: NodeManagedAdmissionOptions = {
      ...pool,
      nodeName,
      aliases: [alias],
      workloadsDir: root,
      nowMs: () => now,
      onCapacityAudit: (entry) => {
        audit.push(entry);
      },
    };
    const signal = new AbortController().signal;
    const host = await modelHostDecisions(root, options, signal);
    const run = await modelRunDecisions(root, options, signal);
    return { decisions: { ...host, ...run }, audit };
  } finally {
    for (const [name, value] of old) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

const baseTable: DecisionTable = {
  decisions: {
    ModelHostAtCeiling: { ran: false, detail: "fixture launch reached" },
    ModelHostHeadroom: { ran: false, detail: "ManagedCapacity: InsufficientHeadroom" },
    ModelHostProfile: undefined,
    ModelHostMissingVictim: "ManagedVictimUnverified: missing",
    ModelHostDesired: { owned: true, budget: { ok: true, budget: 48, reservedAfter: 12 } },
    ModelHostStatus: {
      ownerNodeId: "fixture-owner",
      ledger: "available",
      profile: { kind: "unselected" },
      budgetGiB: 48,
      claims: [],
    },
    ModelRunAdmitted: { ran: false, detail: "fixture launch reached" },
    ModelRunOverBudget: {
      ran: false,
      detail: "BudgetExceeded: committed 0 GiB plus incoming 50 GiB exceeds budget 48 GiB",
    },
    ModelRunUnverifiedCapacity: {
      ran: false,
      detail: "BudgetUnknown: target budget is not a positive finite GiB figure (got NaN)",
    },
  },
  audit: [
    {
      nodeName: "fixture-owner",
      phase: "reservation",
      ledgerCeilingGiB: 72,
      launchHeadroomGiB: 72,
    },
    {
      nodeName: "fixture-owner",
      phase: "launch",
      ledgerCeilingGiB: 48,
      launchHeadroomGiB: 48,
      ledgerHeldGiB: 48,
      requiredHeadroomGiB: 48,
    },
    { nodeName: "fixture-owner", phase: "reservation", ledgerCeilingGiB: 48, launchHeadroomGiB: 8 },
    {
      nodeName: "fixture-owner",
      phase: "launch",
      ledgerCeilingGiB: 48,
      launchHeadroomGiB: 8,
      ledgerHeldGiB: 12,
      requiredHeadroomGiB: 12,
      refusal: "ManagedCapacity: InsufficientHeadroom",
    },
    {
      nodeName: "fixture-owner",
      phase: "profile-preflight",
      ledgerCeilingGiB: 48,
      launchHeadroomGiB: 8,
    },
    {
      nodeName: "fixture-owner",
      phase: "profile-preflight",
      ledgerCeilingGiB: 48,
      launchHeadroomGiB: 8,
    },
    { nodeName: "fixture-owner", phase: "reservation", ledgerCeilingGiB: 48, launchHeadroomGiB: 8 },
    { nodeName: "fixture-owner", phase: "reservation", ledgerCeilingGiB: 48, launchHeadroomGiB: 8 },
  ],
};

function poolOptions(read: Parameters<typeof readStartupSandboxSettings>[0]): PoolOptions {
  const sandboxPoolGiB = sandboxPoolCarveOutGiB(readStartupSandboxSettings(read));
  return { ...(sandboxPoolGiB === undefined ? {} : { sandboxPoolGiB }) };
}

test("base table with the option omitted", async () => {
  expect(await decisionMatrix({})).toEqual(baseTable);
});

test("base table with no sandbox reader", async () => {
  expect(await decisionMatrix(poolOptions(undefined))).toEqual(baseTable);
});

test("base table with a disabled sandbox reader", async () => {
  expect(await decisionMatrix(poolOptions(() => ({ enabled: false })))).toEqual(baseTable);
});

test("base table with a throwing sandbox reader", async () => {
  const throwing = (): never => {
    throw new Error("config unavailable");
  };
  expect(await decisionMatrix(poolOptions(throwing))).toEqual(baseTable);
});

test.each(["{ enabled: false }", "{ enabled: true }"])(
  "base table with agent.yaml sandbox block %s",
  async (block) => {
    const root = mkdtempSync(join(tmpdir(), "llamactl-pool-config-"));
    try {
      const path = join(root, "agent.yaml");
      writeFileSync(
        path,
        `
apiVersion: llamactl/v1
kind: AgentConfig
nodeName: fixture-owner
bindHost: 127.0.0.1
port: 7843
certPath: ${join(root, "fixture.crt")}
keyPath: ${join(root, "fixture.key")}
fingerprint: sha256:${"b".repeat(64)}
tokenHash: ${"a".repeat(64)}
sandbox: ${block}
`,
      );
      expect(loadAgentConfig(path).sandbox).toEqual({ enabled: block === "{ enabled: true }" });
      const read = sandboxConfigReader(path);
      expect(read()).toEqual({ enabled: false });
      expect(await decisionMatrix(poolOptions(read))).toEqual(baseTable);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("an enabled 24 GiB pool refuses the ModelHost at the base ceiling", async () => {
  const result = await decisionMatrix({ sandboxPoolGiB: 24 });
  expect(result).not.toEqual(baseTable);
  expect(result.decisions["ModelHostAtCeiling"]).toEqual({
    ran: false,
    detail: "ManagedCapacity: LedgerCeilingExceeded",
  });
});
