import type { AgentConfig } from "@llamactl/core/config/agent-config";

import { sandboxConfigReader, saveAgentConfig } from "@llamactl/core/config/agent-config";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import type { SandboxService } from "../src/sandbox/procedures.js";
import type { RunningAgent, StartAgentOptions } from "../src/server/serve.js";

import { router } from "../src/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { generateToken, hashToken } from "../src/server/auth.js";
import { startAgentServer } from "../src/server/serve.js";
import { generateSelfSignedCert } from "../src/server/tls.js";

type Factory = NonNullable<StartAgentOptions["sandboxServiceFactory"]>;
type Started = Awaited<ReturnType<Factory>>;
const token = generateToken();
const client = router.createCaller({
  sandboxClaims: { clientId: "ci", priorityCap: 0, maintenance: false },
}).sandbox;

let dir: string;
let tls: Awaited<ReturnType<typeof generateSelfSignedCert>>;
let enabled: NonNullable<StartAgentOptions["sandbox"]>;
let invalid: typeof enabled;

const state = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_CONFIG",
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_RESIDENCY_STORE",
] as const;
const previous = new Map<string, string | undefined>();

function fixtureConfig(): AgentConfig {
  return {
    apiVersion: "llamactl/v1",
    kind: "AgentConfig",
    nodeName: "fixture",
    bindHost: "127.0.0.1",
    port: 7843,
    certPath: tls.certPath,
    keyPath: tls.keyPath,
    fingerprint: tls.fingerprint,
    tokenHash: token.hash,
    sandbox: {
      enabled: true,
      cellRoot: join(dir, "cell"),
      imageAllowlist: [`registry.example/test@sha256:${"a".repeat(64)}`],
      leaseDatabasePath: join(dir, "leases.sqlite"),
      execTokenKeyFile: join(dir, "exec.key"),
      pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
      admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
      clients: [{ id: "ci", tokenHash: hashToken(randomBytes(24).toString("base64url")) }],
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
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-sandbox-startup-"));
  for (const key of state) {
    previous.set(key, process.env[key]);
    process.env[key] = join(dir, key.toLowerCase());
  }
  tls = await generateSelfSignedCert({ dir, commonName: "127.0.0.1" });
  writeFileSync(join(dir, "exec.key"), randomBytes(32), { mode: 0o600 });
  const config = fixtureConfig();
  const validPath = join(dir, "valid.yaml");
  saveAgentConfig(config, validPath);
  enabled = sandboxConfigReader(validPath);

  const invalidPath = join(dir, "invalid.yaml");
  writeFileSync(invalidPath, stringify({ ...config, sandbox: { enabled: true } }));
  invalid = sandboxConfigReader(invalidPath);
});

afterAll(() => {
  for (const [key, value] of previous) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

function start(overrides: Partial<StartAgentOptions>): RunningAgent {
  return startAgentServer({
    tokenHash: token.hash,
    tls: { certPath: tls.certPath, keyPath: tls.keyPath },
    advertiseMdns: false,
    onAuthenticated: () => undefined,
    ...overrides,
  });
}

async function expectHealthy(agent: RunningAgent): Promise<void> {
  const response = await fetch(`${agent.url}/health`, { tls: { ca: tls.certPem } });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("ok");
}

function fakeStarted(close: () => Promise<void>): Started {
  const call = (): Promise<never> => Promise.reject(new Error("fixture service reached"));
  const control: SandboxService["control"] = {
    offer: call,
    acquire: call,
    renew: call,
    release: call,
    list: call,
    events: call,
    drain: call,
  };
  return {
    service: {
      control,
      clientBearer: () => "fixture",
      operatorBearer: () => "fixture",
      clientIds: () => ["ci"],
    },
    close,
  };
}

const inactive: [string, Partial<StartAgentOptions>][] = [
  ["absent", {}],
  ["disabled", { sandbox: () => ({ enabled: false }) }],
  ["invalid", { sandbox: () => invalid() }],
  [
    "throwing",
    {
      sandbox: (): never => {
        throw new Error("reader failed");
      },
    },
  ],
];

for (const [name, overrides] of inactive) {
  test(`${name} sandbox block invokes no factory`, async () => {
    const factory = mock<Factory>(() => Promise.resolve(fakeStarted(() => Promise.resolve())));
    const agent = start({ ...overrides, sandboxServiceFactory: factory });
    try {
      await expectHealthy(agent);
      expect(factory).not.toHaveBeenCalled();
    } finally {
      await agent.stop();
    }
  });
}

// Kills: the running service reading a failed read of agent.yaml the same as `enabled: false`.
test("the service factory receives the sandbox block reader", async () => {
  const pending = Promise.withResolvers<Started>();
  const factory = mock<Factory>(() => pending.promise);
  const sandboxBlock = (): undefined => undefined;
  const agent = start({ sandbox: enabled, sandboxBlock, sandboxServiceFactory: factory });
  try {
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]?.[0].liveBlock).toBe(sandboxBlock);
  } finally {
    pending.resolve(fakeStarted(() => Promise.resolve()));
    await agent.stop();
  }
});

test("enabled sandbox starts asynchronously and stop waits for service close", async () => {
  const pending = Promise.withResolvers<Started>();
  const closeEntered = Promise.withResolvers<undefined>();
  const closeRelease = Promise.withResolvers<undefined>();
  const close = mock(async (): Promise<void> => {
    closeEntered.resolve(undefined);
    await closeRelease.promise;
  });
  const factory = mock<Factory>(() => pending.promise);
  const agent = start({ sandbox: enabled, sandboxServiceFactory: factory });
  let stopping: Promise<void> | undefined;
  try {
    expect(agent.port).toBeGreaterThan(0);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]?.[0].settings.execTokenKeyFile).toBe(join(dir, "exec.key"));
    await expectUnpublished();
    pending.resolve(fakeStarted(close));
    await expectHealthy(agent);
    expect(await client.offer(undefined).catch((error: unknown) => error)).toMatchObject({
      message: "fixture service reached",
    });

    let done = false;
    stopping = agent.stop().then(() => {
      done = true;
    });
    await closeEntered.promise;
    expect(done).toBe(false);
    closeRelease.resolve(undefined);
    await stopping;
    expect(close).toHaveBeenCalledTimes(1);
    await expectUnpublished();
  } finally {
    pending.resolve(fakeStarted(close));
    closeRelease.resolve(undefined);
    await (stopping ?? agent.stop());
  }
});

test("sandbox factory failure leaves the agent healthy and the service unpublished", async () => {
  const pending = Promise.withResolvers<Started>();
  const factory = mock<Factory>(() => pending.promise);
  const agent = start({ sandbox: enabled, sandboxServiceFactory: factory });
  try {
    pending.reject(new Error("fixture factory failure"));
    await pending.promise.catch(() => undefined);
    await expectHealthy(agent);
    expect(factory).toHaveBeenCalledTimes(1);
    await expectUnpublished();
  } finally {
    await agent.stop();
  }
});

test("stopping during startup closes the late service without publishing it", async () => {
  const pending = Promise.withResolvers<Started>();
  let offerWhileClosing: unknown;
  const close = mock(async (): Promise<void> => {
    offerWhileClosing = await client.offer(undefined).catch((error: unknown) => error);
  });
  const factory = mock<Factory>(() => pending.promise);
  const agent = start({ sandbox: enabled, sandboxServiceFactory: factory });
  const stopping = agent.stop();
  pending.resolve(fakeStarted(close));
  await stopping;
  expect(close).toHaveBeenCalledTimes(1);
  expect(offerWhileClosing).toMatchObject({ code: "PRECONDITION_FAILED" });
  await expectUnpublished();
});

test("agent startup rollback closes a pending sandbox service without publishing it", async () => {
  const pending = Promise.withResolvers<Started>();
  const closed = Promise.withResolvers<undefined>();
  const factory = mock<Factory>(() => pending.promise);
  expect(() =>
    start({
      sandbox: enabled,
      sandboxServiceFactory: factory,
      tls: { ...tls, certPath: join(dir, "missing-cert.pem") },
    }),
  ).toThrow();
  expect(factory).toHaveBeenCalledTimes(1);
  pending.resolve(
    fakeStarted(() => {
      closed.resolve(undefined);
      return Promise.resolve();
    }),
  );
  await closed.promise;
  await expectUnpublished();
});

async function expectUnpublished(): Promise<void> {
  expect(await client.offer(undefined).catch((error: unknown) => error)).toMatchObject({
    code: "PRECONDITION_FAILED",
  });
}
