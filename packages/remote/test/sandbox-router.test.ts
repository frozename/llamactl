import type { AcquireResponse, Lease, SandboxEvent, SandboxOffer } from "@cell/contract";
import type { ControlError, ControlEvent, ControlRequest, ControlResult } from "@cell/node";

import { sandboxConfigReader, saveAgentConfig } from "@llamactl/core/config/agent-config";
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SandboxService } from "../src/sandbox/procedures.js";

import { router } from "../src/router.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { publishSandboxService } from "../src/sandbox/procedures.js";
import { hashToken } from "../src/server/auth.js";
import { handleSandboxRequest, type StartAgentOptions } from "../src/server/serve.js";

const sandboxClaims = { clientId: "ci", priorityCap: 2, maintenance: false };
type Caller = ReturnType<typeof router.createCaller>["sandbox"];
const operator = router.createCaller({}).sandbox;
const client = router.createCaller({ sandboxClaims }).sandbox;
const node = "fixture";
const limits = { memGiB: 6, cpuPct: 100, pids: 1024, timeoutS: 900, outputMaxBytes: 16777216 };
const grant = {
  leaseId: "lease-ci",
  node,
  expiresAt: 120,
  kind: "check",
  class: "check-standard",
  flavour: "linux-container",
  workspaceKey: "project",
  limits,
} as const;
const lease: Lease = {
  ...grant,
  client: "ci",
  tag: "check",
  createdAt: 60,
  preemptible: true,
  state: "active",
};
const otherLease = { ...lease, client: "other", leaseId: "lease-other" };
const acquired: AcquireResponse = {
  ok: true,
  ...grant,
  execToken: "fixture",
  ssh: { host: "worker.example", port: 22, user: "cell", hostKeyFingerprint: "fixture" },
};
const refused: AcquireResponse = { ok: false, reason: "ConcurrencyCap", detail: "Pool full" };
const offer: SandboxOffer = {
  node,
  enabled: true,
  draining: false,
  os: "linux",
  arch: "arm64",
  cpuCount: 4,
  flavours: [],
  kinds: [],
  classes: [],
  toolchains: { bun: ["1.4.3"] },
  contract: "v1",
  pool: { memGiB: 24, usedGiB: 0, cpuQuotaPct: 400, slots: { total: 4, used: 0 } },
  host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 1, freeInodesPct: 100 },
  guard: { state: "closed", probes: [] },
};
const event: SandboxEvent = {
  id: "c2",
  node,
  at: 60,
  client: "ci",
  type: "refuse",
  reason: "ConcurrencyCap",
};
const nextEvent = { ...event, id: "c3" };
const releaseReply = { released: true } as const;
const renewReply = { ok: true, expiresAt: 120, execToken: "fixture" } as const;
const drainReply = { draining: true };
const opBearer = "test-operator";

type Method = keyof SandboxService["control"];
type Recorded = ControlRequest & { method: Method; signal?: AbortSignal };
const calls: Recorded[] = [];
let restore: () => void;
let nodeError: ControlError | undefined;
let acquireReply: AcquireResponse;
let acquireBarrier: Promise<void> | undefined;
let defaultRenew: typeof renewReply | { ok: false; reason: "Unknown" };
let stream: (signal: AbortSignal) => AsyncIterable<ControlEvent, void, unknown>;

function defaultStream(): AsyncIterable<ControlEvent, void, unknown> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<ControlEvent, void, unknown> {
      const queued = [
        { id: event.id, data: event },
        { id: nextEvent.id, data: nextEvent },
      ].values();
      return { next: () => Promise.resolve(queued.next()) };
    },
  };
}

function reply<T>(method: Method, request: ControlRequest, data: T): ControlResult<T> {
  calls.push({ ...request, method });
  return nodeError === undefined ? { ok: true, data } : { ok: false, error: nodeError };
}

function fakeList(request: ControlRequest): ControlResult<Lease[]> {
  const clientId = request.bearer?.split(":")[0];
  const input = request.input as { client?: string };
  const result = reply("list", request, clientId === "other" ? [otherLease] : [lease]);
  if (result.ok && input.client !== undefined && input.client !== clientId) {
    return { ok: false, error: { code: "FORBIDDEN", message: "Foreign client" } };
  }
  return result;
}

function fakeService(): SandboxService {
  return {
    clientIds: () => ["ci", "other"],
    clientBearer: (id, procedure) => `${id}:${procedure}`,
    operatorBearer: () => opBearer,
    control: {
      offer: (req) => Promise.resolve(reply("offer", req, offer)),
      acquire: async (req): Promise<ControlResult<AcquireResponse>> => {
        const result = reply("acquire", req, acquireReply);
        if (acquireBarrier !== undefined) await acquireBarrier;
        return result;
      },
      renew: (req) => Promise.resolve(reply("renew", req, defaultRenew)),
      release: (req) => Promise.resolve(reply("release", req, releaseReply)),
      list: (req) => Promise.resolve(fakeList(req)),
      events: (req) => Promise.resolve(reply("events", req, stream(req.signal))),
      drain: (req) => Promise.resolve(reply("drain", req, drainReply)),
    },
  };
}

beforeEach(() => {
  calls.length = 0;
  nodeError = undefined;
  acquireReply = acquired;
  acquireBarrier = undefined;
  defaultRenew = renewReply;
  stream = defaultStream;
  restore = publishSandboxService(fakeService());
});

afterEach(() => {
  restore();
});

async function readEvent(caller: Caller, input: unknown): Promise<unknown> {
  const iterator = (await caller.events(input))[Symbol.asyncIterator]();
  try {
    const value = await iterator.next();
    return value.value;
  } finally {
    await iterator.return?.();
  }
}

const procedures: [Method, (caller: Caller, input: unknown) => Promise<unknown>, unknown][] = [
  ["offer", (caller, input): Promise<unknown> => caller.offer(input), offer],
  ["acquire", (caller, input): Promise<unknown> => caller.acquire(input), acquired],
  ["renew", (caller, input): Promise<unknown> => caller.renew(input), renewReply],
  ["release", (caller, input): Promise<unknown> => caller.release(input), releaseReply],
  ["list", (caller, input): Promise<unknown> => caller.list(input), [lease]],
  ["events", readEvent, [event.id, event, expect.any(Symbol)]],
  ["drain", (caller, input): Promise<unknown> => caller.drain(input), drainReply],
];

const errors = ["UNAUTHORIZED", "FORBIDDEN", "BAD_REQUEST", "INTERNAL_SERVER_ERROR"] as const;

for (const [method, call, result] of procedures) {
  const caller = method === "drain" ? operator : client;
  const bearer = method === "drain" ? opBearer : `ci:sandbox.${method}`;
  const input = { passthrough: true };
  test(`${method} passes data, input and its specific bearer`, async () => {
    expect(await call(caller, input)).toEqual(result);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ bearer, method, input });
    if (method === "events") expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  for (const code of errors) {
    test(`${method} preserves the node's ${code} and message`, async () => {
      nodeError = { code, message: "Node fixture error" };
      expect(await call(caller, input).catch((error: unknown) => error)).toMatchObject(nodeError);
    });
  }

  if (method !== "drain" && method !== "list") {
    test(`${method} requires claims before using the service`, async () => {
      restore();
      expect(await call(operator, input).catch((error: unknown) => error)).toMatchObject({
        code: "UNAUTHORIZED",
      });
      expect(calls).toEqual([]);
    });
  }
}

test("undefined input becomes an empty object and null passes through", async () => {
  await client.offer(undefined);
  await client.offer(null);
  expect(calls.map(({ input }) => input)).toEqual([{}, null]);
});

test("acquire and renew refusals remain data", async () => {
  acquireReply = refused;
  defaultRenew = { ok: false, reason: "Unknown" };
  expect(await client.acquire({})).toBe(refused);
  expect(await client.renew({})).toBe(defaultRenew);
});

test("drain refuses sandbox claims before consulting the service", async () => {
  restore();
  expect(await client.drain({ draining: true }).catch((error: unknown) => error)).toMatchObject({
    code: "FORBIDDEN",
  });
  expect(calls).toEqual([]);
});

test("operator list combines all live clients' leases using scoped credentials", async () => {
  expect(await operator.list(undefined)).toEqual([lease, otherLease]);
  expect(calls).toEqual([
    { bearer: "ci:sandbox.list", method: "list", input: { client: "ci" } },
    { bearer: "other:sandbox.list", method: "list", input: { client: "other" } },
  ]);
});

test("operator list filters to a known client or returns no leases for an unknown client", async () => {
  expect(await operator.list({ client: "other" })).toEqual([otherLease]);
  expect(await operator.list({ client: "unknown" })).toEqual([]);
  expect(calls).toEqual([
    { bearer: "other:sandbox.list", method: "list", input: { client: "other" } },
  ]);
});

test("operator list fails on the first node error", async () => {
  nodeError = { code: "INTERNAL_SERVER_ERROR", message: "Unavailable store" };
  expect(await operator.list(undefined).catch((error: unknown) => error)).toMatchObject(nodeError);
  expect(calls).toHaveLength(1);
});

test.each([[{ bogus: 1 }], [{ client: 1 }], [null], [[]]])(
  "operator list refuses malformed input %j",
  async (input) => {
    expect(await operator.list(input).catch((error: unknown) => error)).toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(calls).toEqual([]);
  },
);

test("client list leaves foreign client checks to the node", async () => {
  expect(await client.list({ client: "other" }).catch((error: unknown) => error)).toMatchObject({
    code: "FORBIDDEN",
    message: "Foreign client",
  });
  expect(calls).toEqual([
    { bearer: "ci:sandbox.list", method: "list", input: { client: "other" } },
  ]);
});

test("unpublished service returns PRECONDITION_FAILED", async () => {
  restore();
  expect(await client.offer(undefined).catch((error: unknown) => error)).toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "sandbox disabled",
  });
});

test("the fifth acquire for one client is refused until a call settles", async () => {
  const barrier = Promise.withResolvers<undefined>();
  acquireBarrier = barrier.promise;
  const pending = Array.from({ length: 4 }, () => client.acquire({}));
  const other = router.createCaller({ sandboxClaims: { ...sandboxClaims, clientId: "other" } });
  try {
    expect(await client.acquire({}).catch((error: unknown) => error)).toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(calls).toHaveLength(4);
    pending.push(other.sandbox.acquire({}));
  } finally {
    barrier.resolve(undefined);
    expect(await Promise.all(pending)).toEqual(Array.from({ length: 5 }, () => acquired));
  }
  expect(await client.acquire({})).toEqual(acquired);
});

test("the fifth open stream is refused until one closes", async () => {
  const iterators = await Promise.all(
    Array.from({ length: 4 }, async () => (await client.events(undefined))[Symbol.asyncIterator]()),
  );
  try {
    const open = await Promise.all(iterators.map((iterator) => iterator.next()));
    expect(open.map(({ done }) => done)).toEqual([false, false, false, false]);
    expect(await readEvent(client, {}).catch((error: unknown) => error)).toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(calls).toHaveLength(4);
  } finally {
    for (const iterator of iterators) await iterator.return?.();
  }
  expect(await readEvent(client, {})).toEqual([event.id, event, expect.any(Symbol)]);
});

test("events emits ordered tracked ids and passes the caller's abort signal", async () => {
  const abort = new AbortController();
  stream = async function* (signal): AsyncGenerator<ControlEvent, void, unknown> {
    for await (const item of defaultStream()) {
      if (signal.aborted) return;
      yield item;
    }
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
    }
  };
  const caller = router.createCaller({ sandboxClaims }, { signal: abort.signal }).sandbox;
  const iterator = (await caller.events(undefined))[Symbol.asyncIterator]();
  try {
    const first: unknown = (await iterator.next()).value;
    const second: unknown = (await iterator.next()).value;
    expect(first).toEqual([event.id, event, expect.any(Symbol)]);
    expect(second).toEqual([nextEvent.id, nextEvent, expect.any(Symbol)]);
    const pending = iterator.next();
    expect(calls[0]?.signal?.aborted).toBe(false);
    abort.abort();
    expect(await pending).toMatchObject({ done: true });
    expect(calls[0]?.signal?.aborted).toBe(true);
  } finally {
    abort.abort();
    await iterator.return?.();
  }
});

function waitingStream(opened: () => void): typeof stream {
  return (signal) => ({
    [Symbol.asyncIterator](): AsyncIterator<ControlEvent, void, unknown> {
      return {
        next: (): Promise<IteratorResult<ControlEvent, void>> =>
          new Promise((resolve) => {
            opened();
            signal.addEventListener(
              "abort",
              () => {
                resolve({ done: true, value: undefined });
              },
              { once: true },
            );
          }),
      };
    },
  });
}

// Kills: a revoked client's open events stream running on until its credential expires.
test("events ends an open stream once its client leaves the live client list", async () => {
  let live = ["ci", "other"];
  restore();
  restore = publishSandboxService({ ...fakeService(), clientIds: () => live });
  const opened = Promise.withResolvers<undefined>();
  stream = waitingStream(() => {
    opened.resolve(undefined);
  });
  jest.useFakeTimers();
  try {
    const iterator = (await client.events(undefined))[Symbol.asyncIterator]();
    const pending = iterator.next();
    await opened.promise;
    jest.advanceTimersByTime(5000);
    expect(calls[0]?.signal?.aborted).toBe(false);
    live = ["other"];
    jest.advanceTimersByTime(1000);
    expect(calls[0]?.signal?.aborted).toBe(true);
    expect(await pending).toMatchObject({ done: true });
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

const httpToken = "ll_sbx_" + randomBytes(24).toString("base64url");
let httpDir: string;
let httpOptions: StartAgentOptions;
beforeAll(() => {
  httpDir = mkdtempSync(join(tmpdir(), "llamactl-sandbox-http-"));
  const path = join(httpDir, "agent.yaml");
  const tokenHash = hashToken(opBearer);
  saveAgentConfig(
    {
      apiVersion: "llamactl/v1",
      kind: "AgentConfig",
      nodeName: node,
      bindHost: "127.0.0.1",
      port: 7843,
      certPath: join(httpDir, "cert.pem"),
      keyPath: join(httpDir, "key.pem"),
      fingerprint: `sha256:${"a".repeat(64)}`,
      tokenHash,
      sandbox: {
        enabled: true,
        cellRoot: join(httpDir, "cell"),
        imageAllowlist: [`registry.example/test@sha256:${"a".repeat(64)}`],
        leaseDatabasePath: join(httpDir, "leases.sqlite"),
        execTokenKeyFile: join(httpDir, "exec.key"),
        pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
        admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
        clients: [{ id: "ci", tokenHash: hashToken(httpToken) }],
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
    },
    path,
  );
  httpOptions = { tokenHash, sandbox: sandboxConfigReader(path) };
});

afterAll(() => {
  rmSync(httpDir, { recursive: true, force: true });
});

async function sandboxHttp(path: string, init: RequestInit): Promise<Response> {
  const url = new URL(`https://fixture.example/trpc/sandbox.${path}`);
  const req = new Request(url.href, init);
  return await handleSandboxRequest(req, url, "/trpc", httpToken, httpOptions, {
    address: "127.0.0.1",
  });
}

// Kills: default tRPC error formatting exposes the sandbox error stack.
test("HTTP sandbox errors preserve the code and message without a stack", async () => {
  nodeError = { code: "BAD_REQUEST", message: "Invalid offer input" };
  const response = await sandboxHttp("offer", {});
  expect(response.status).toBe(400);
  const body: unknown = await response.json();
  expect(body).toEqual({
    error: {
      code: -32600,
      message: "Invalid offer input",
      data: { code: "BAD_REQUEST", httpStatus: 400, path: "sandbox.offer" },
    },
  });
  expect(body).not.toHaveProperty("error.data.stack");
});

test("HTTP events forwards Last-Event-ID and emits tracked SSE frames", async () => {
  const response = await sandboxHttp("events?lastEventId=query-cursor", {
    headers: { Accept: "text/event-stream", "Last-Event-ID": "c1" },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const body = await response.text();
  expect(body).toContain(`data: ${JSON.stringify(event)}\nid: c2\n\n`);
  expect(body).toContain(`data: ${JSON.stringify(nextEvent)}\nid: c3\n\n`);
  expect(calls[0]?.input).toEqual({ lastEventId: "c1" });
});

test("HTTP events sends a node error before the first frame as serialized-error", async () => {
  nodeError = { code: "BAD_REQUEST", message: "Invalid cursor" };
  const response = await sandboxHttp("events", { headers: { Accept: "text/event-stream" } });
  expect(response.status).toBe(200);
  const frames = await response.text();
  expect(frames).toContain("event: serialized-error");
  expect(frames).toContain('"code":"BAD_REQUEST"');
  expect(frames).toContain('"message":"Invalid cursor"');
});

test("HTTP sandbox credentials cannot drain the service", async () => {
  const response = await sandboxHttp("drain", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ draining: true }),
  });
  expect(response.status).toBe(403);
  expect(calls).toEqual([]);
});
