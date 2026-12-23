import type { AcquireResponse } from "@cell/contract";
import type { ControlError, ControlResult } from "@cell/node";

import { afterEach, beforeEach, expect, test } from "bun:test";

import type { SandboxService } from "../src/sandbox/procedures.js";

import { router } from "../src/router.js";
import { createGuardLeases } from "../src/sandbox/guard-leases.js";
import { publishSandboxService } from "../src/sandbox/procedures.js";
import { recordSandboxPreemption, registry } from "../src/server/metrics.js";

const ACQUIRES = "llamactl_sandbox_acquire_total";
const PREEMPTIONS = "llamactl_sandbox_preemptions_total";
const clientId = "lease-metrics-ci";
const claims = { clientId, priorityCap: 2, maintenance: false };
const client = router.createCaller({ sandboxClaims: claims }).sandbox;
const operator = router.createCaller({}).sandbox;
const limits = { memGiB: 6, cpuPct: 100, pids: 1024, timeoutS: 900, outputMaxBytes: 16777216 };
const granted: AcquireResponse = {
  ok: true,
  leaseId: "lease-metrics",
  node: "fixture",
  expiresAt: 120,
  kind: "check",
  class: "check-standard",
  flavour: "linux-container",
  workspaceKey: "project",
  limits,
  execToken: "fixture",
  ssh: { host: "worker.example", port: 22, user: "cell", hostKeyFingerprint: "fixture" },
};

let reply: () => Promise<ControlResult<AcquireResponse>>;
let restore: () => void;

function fakeService(): SandboxService {
  const unused = (): Promise<never> => Promise.reject(new Error("unused fixture procedure"));
  return {
    clientIds: () => [clientId],
    clientBearer: (id, procedure) => `${id}:${procedure}`,
    operatorBearer: () => "operator",
    control: {
      offer: unused,
      acquire: () => reply(),
      renew: unused,
      release: unused,
      list: unused,
      events: unused,
      drain: unused,
    },
  };
}

function answer(data: AcquireResponse): () => Promise<ControlResult<AcquireResponse>> {
  return () => Promise.resolve({ ok: true, data });
}

function fail(error: ControlError): () => Promise<ControlResult<AcquireResponse>> {
  return () => Promise.resolve({ ok: false, error });
}

beforeEach(() => {
  reply = answer(granted);
  restore = publishSandboxService(fakeService());
});

afterEach(() => {
  restore();
});

type Sample = { labels: Record<string, string>; value: number };

async function samples(name: string): Promise<Sample[]> {
  const found: Sample[] = [];
  for (const line of (await registry.metrics()).split("\n")) {
    const match = /^([a-z_]+)\{([^}]*)\} (\S+)$/.exec(line);
    if (match?.[1] !== name) continue;
    const labels: Record<string, string> = {};
    for (const [, key, value] of (match[2] ?? "").matchAll(/(\w+)="([^"]*)"/g)) {
      if (key !== undefined && key !== "service") labels[key] = value ?? "";
    }
    found.push({ labels, value: Number(match[3]) });
  }
  return found;
}

async function value(name: string, labels: Record<string, string>): Promise<number> {
  const wanted = JSON.stringify(Object.entries(labels).sort());
  const sample = (await samples(name)).find(
    (entry) => JSON.stringify(Object.entries(entry.labels).sort()) === wanted,
  );
  return sample?.value ?? 0;
}

async function total(name: string): Promise<number> {
  return (await samples(name)).reduce((sum, entry) => sum + entry.value, 0);
}

async function expectCounted(
  labels: Record<string, string>,
  run: () => Promise<unknown>,
): Promise<void> {
  const before = await value(ACQUIRES, labels);
  await run().catch(() => undefined);
  expect([labels, (await value(ACQUIRES, labels)) - before]).toEqual([labels, 1]);
}

test("a granted acquire is counted under its client", async () => {
  await expectCounted({ client: clientId, outcome: "granted" }, () => client.acquire({}));
});

test("a node refusal is counted with its reason", async () => {
  reply = answer({ ok: false, reason: "LoadHigh", detail: "Load above the admission limit" });
  await expectCounted({ client: clientId, outcome: "refused", reason: "LoadHigh" }, () =>
    client.acquire({}),
  );
});

test("node and transport errors are counted with their error code", async () => {
  reply = fail({ code: "BAD_REQUEST", message: "Invalid acquire input" });
  await expectCounted({ client: clientId, outcome: "error", reason: "BAD_REQUEST" }, () =>
    client.acquire({}),
  );
  reply = (): Promise<never> => Promise.reject(new Error("fixture store unavailable"));
  await expectCounted({ client: clientId, outcome: "error", reason: "INTERNAL_SERVER_ERROR" }, () =>
    client.acquire({}),
  );
});

test("an acquire while no service is published is counted as PRECONDITION_FAILED", async () => {
  restore();
  await expectCounted({ client: clientId, outcome: "error", reason: "PRECONDITION_FAILED" }, () =>
    client.acquire({}),
  );
});

test("an acquire over the in-flight cap is counted as TOO_MANY_REQUESTS", async () => {
  const barrier = Promise.withResolvers<undefined>();
  reply = async (): Promise<ControlResult<AcquireResponse>> => {
    await barrier.promise;
    return { ok: true, data: granted };
  };
  const grantedBefore = await value(ACQUIRES, { client: clientId, outcome: "granted" });
  const pending = Array.from({ length: 4 }, () => client.acquire({}));
  try {
    await expectCounted({ client: clientId, outcome: "error", reason: "TOO_MANY_REQUESTS" }, () =>
      client.acquire({}),
    );
  } finally {
    barrier.resolve(undefined);
    await Promise.all(pending);
  }
  expect((await value(ACQUIRES, { client: clientId, outcome: "granted" })) - grantedBefore).toBe(4);
});

test("an acquire without sandbox claims is not counted", async () => {
  const before = await total(ACQUIRES);
  expect(await operator.acquire({}).catch((error: unknown) => error)).toMatchObject({
    code: "UNAUTHORIZED",
  });
  expect((await total(ACQUIRES)) - before).toBe(0);
});

function preemptControl(result: () => Promise<unknown>): Parameters<typeof createGuardLeases>[0] {
  return {
    list: () => Promise.resolve({ ok: true, data: [] }),
    preempt: result,
  } as unknown as Parameters<typeof createGuardLeases>[0];
}

test("a preemption is counted under the lease's client only when the call commits it", async () => {
  const lease = { leaseId: "lease-metrics", client: "preempt-ci", preemptible: true };
  const committed = createGuardLeases(
    preemptControl(() =>
      Promise.resolve({ ok: true, data: { preempted: true, state: "preempted" } }),
    ),
    (id, procedure) => `${id}:${procedure}`,
    () => ["preempt-ci"],
    recordSandboxPreemption,
  );
  const before = await value(PREEMPTIONS, { client: "preempt-ci" });
  await committed.preempt(lease);
  expect((await value(PREEMPTIONS, { client: "preempt-ci" })) - before).toBe(1);

  // A retry after a lost response, or a lease that already ended, commits nothing.
  for (const state of ["preempted", "expired", "released", "unknown"] as const) {
    const settled = createGuardLeases(
      preemptControl(() => Promise.resolve({ ok: true, data: { preempted: false, state } })),
      (id, procedure) => `${id}:${procedure}`,
      () => ["preempt-ci"],
      recordSandboxPreemption,
    );
    await settled.preempt(lease);
  }
  const failed = createGuardLeases(
    preemptControl(() =>
      Promise.resolve({ ok: false, error: { code: "INTERNAL_SERVER_ERROR", message: "down" } }),
    ),
    (id, procedure) => `${id}:${procedure}`,
    () => ["preempt-ci"],
    recordSandboxPreemption,
  );
  expect(await failed.preempt(lease).catch((error: unknown) => error)).toMatchObject({
    message: "Unable to preempt lease",
  });
  expect((await value(PREEMPTIONS, { client: "preempt-ci" })) - before).toBe(1);
});
