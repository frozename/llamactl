import type { IsolationBackend, IsolationUnit } from "@cell/executor";

import { AcquireResponseSchema, SandboxOfferSchema } from "@cell/contract";
import { resolveSandboxBlock } from "@llamactl/core/config/agent-sandbox-config";
import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import cellPin from "../../../vendor/cell.pin.json" with { type: "json" };
import { router } from "../src/router.js";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { readExecTokenKey } from "../src/sandbox/exec-token-key.js";
import { createMeasuredHostFacts } from "../src/sandbox/host-facts.js";
import { listPodmanContainerNames, liveLeaseIds } from "../src/sandbox/inventory.js";
import { createSandboxService, startSandboxSweep } from "../src/sandbox/node.js";
import { publishSandboxService } from "../src/sandbox/procedures.js";
import { hashToken } from "../src/server/auth.js";

const initialClient = {
  id: "ci",
  tokenHash: hashToken("fixture"),
  priorityCap: 2,
  maintenance: false,
};
const sandboxClaims = { clientId: "ci", priorityCap: 2, maintenance: false };
const client = router.createCaller({ sandboxClaims }).sandbox;
const operator = router.createCaller({}).sandbox;
const clock = 100;
const epochSeconds = (): number => clock;
type EnabledSettings = Extract<
  ReturnType<typeof resolveSandboxBlock>["settings"],
  { enabled: true }
>;
let root: string;
let settings: EnabledSettings;
let clients: (typeof initialClient)[];
let started: Awaited<ReturnType<typeof createSandboxService>> | undefined;
let restore: (() => void) | undefined;

const backend: IsolationBackend = {
  flavour: "linux-container",
  probe: () => Promise.resolve({ available: true, detail: "fake" }),
  hasUnfinishedWorkspacePublish: () => Promise.resolve(false),
  createWorkspace: () => Promise.reject(new Error("unexpected workspace allocation")),
  createLease: () => Promise.reject(new Error("unexpected lease allocation")),
};

function fixtureSettings(dir: string): EnabledSettings {
  const { settings } = resolveSandboxBlock(
    {
      enabled: true,
      nodeId: "configured-node",
      cellRoot: dir,
      imageAllowlist: [`registry.example/test@sha256:${"a".repeat(64)}`],
      leaseDatabasePath: join(dir, "leases.sqlite"),
      execTokenKeyFile: join(dir, "exec.key"),
      pool: { name: "fixture", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
      admission: {
        hostMemoryReserveGiB: 8,
        maxLoad1: 4,
        maxSwapPct: 25,
        activeLeaseLimit: 4,
        minDiskGiB: 1,
      },
      clients: [initialClient],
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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-sandbox-node-"));
  settings = fixtureSettings(root);
  clients = [initialClient];
  writeFileSync(settings.execTokenKeyFile, randomBytes(32), { mode: 0o600 });
  started = undefined;
  restore = undefined;
});

afterEach(async () => {
  try {
    await started?.close();
  } finally {
    restore?.();
    rmSync(root, { recursive: true, force: true });
  }
});

async function start(
  listContainerNames = (): readonly string[] => [],
): ReturnType<typeof createSandboxService> {
  started = await createSandboxService({
    settings,
    liveSettings: () => settings,
    liveClients: () => clients,
    nodeName: "default-node",
    backends: [backend],
    platform: "linux",
    epochSeconds,
    listContainerNames,
  });
  restore = publishSandboxService(started.service);
  return started;
}

const acquire = {
  client: "ci",
  kind: "check",
  class: "check-standard",
  tag: "unit-check",
  ttlS: 60,
  priority: 0,
  preemptible: true,
  requirements: { bun: "1.4.3" },
  waitMs: 0,
};

test("offer uses the configured node, pool and interim catalogue", async () => {
  await start();
  expect(await client.offer(undefined)).toMatchObject({
    node: "configured-node",
    enabled: true,
    classes: [{ id: "check-standard", kind: "check", flavours: ["linux-container"] }],
    pool: { memGiB: 24, cpuQuotaPct: 400, slots: { total: 4, used: 0 } },
    guard: { state: "closed", probes: [] },
  });
});

test("default host facts refuse a valid acquire before backend allocation", async () => {
  await start();
  expect(await client.acquire(acquire)).toMatchObject({
    ok: false,
    reason: "HostMemoryHeadroomLow",
  });
  expect(await client.list(undefined)).toEqual([]);
});

test("a repository allowlist refuses other and missing repositories before admission", async () => {
  settings = { ...settings, repoAllowlist: ["github.example/team/allowed"] };
  await start();
  const requirements = { bun: "1.4.3" };
  const refusal = {
    ok: false,
    reason: "KindNotOffered",
    detail: "The repository is not in the sandbox repository allowlist",
  } as const;
  const other = { ...acquire, requirements: { ...requirements, repoKey: "github.example/other" } };
  expect(await client.acquire(other)).toEqual(refusal);
  expect(await client.acquire({ ...acquire, requirements })).toEqual(refusal);
  expect(AcquireResponseSchema.safeParse(refusal).success).toBe(true);
  const allowed = {
    ...acquire,
    requirements: { ...requirements, repoKey: "github.example/team/allowed" },
  };
  expect(await client.acquire(allowed)).toMatchObject({
    ok: false,
    reason: "HostMemoryHeadroomLow",
  });
  const invalid = await client.acquire({ ...other, extra: true }).catch((error: unknown) => error);
  expect(invalid).toMatchObject({ code: "BAD_REQUEST" });
  expect(await client.list(undefined)).toEqual([]);
});

test("an empty repository allowlist admits any repository to admission", async () => {
  await start();
  expect(settings.repoAllowlist).toEqual([]);
  const repoKey = "github.example/any/repository";
  expect(
    await client.acquire({ ...acquire, requirements: { bun: "1.4.3", repoKey } }),
  ).toMatchObject({ ok: false, reason: "HostMemoryHeadroomLow" });
});

test("renew and repeated release of an absent lease are ordinary replies", async () => {
  await start();
  const leaseId = "absent-lease";
  expect(await client.renew({ leaseId, ttlS: 60 })).toEqual({ ok: false, reason: "Unknown" });
  expect(await client.release({ leaseId })).toEqual({ released: true });
  expect(await client.release({ leaseId })).toEqual({ released: true });
});

test("events starts at the current tail and finishes on caller abort", async () => {
  const { service } = await start();
  const opened = Promise.withResolvers<undefined>();
  const eventsHandler = service.control.events;
  const observe: typeof eventsHandler = async (request) => {
    const result = await eventsHandler(request);
    opened.resolve(undefined);
    return result;
  };
  service.control.events = observe;
  const stop = new AbortController();
  const caller = router.createCaller({ sandboxClaims }, { signal: stop.signal }).sandbox;
  const events = await caller.events(undefined);
  const iterator = events[Symbol.asyncIterator]();
  try {
    const next = iterator.next();
    // A refusal after subscription is a visible event even though no lease can be granted.
    await opened.promise;
    await client.acquire(acquire);
    const { done, value }: { done?: boolean; value: unknown } = await next;
    expect(done).toBe(false);
    expect(value).toMatchObject([
      expect.any(String),
      { type: "refuse", reason: "HostMemoryHeadroomLow" },
      expect.any(Symbol),
    ]);
    const pending = iterator.next();
    stop.abort();
    expect(await pending).toMatchObject({ done: true });
  } finally {
    stop.abort();
    await iterator.return?.();
  }
});

test("operator drain updates the node", async () => {
  await start();
  expect(await operator.drain({ draining: true })).toEqual({ draining: true });
  expect(await client.offer(undefined)).toMatchObject({ draining: true });
});

test("the operator offer read returns the node's own offer and its drain state", async () => {
  await start();
  const before = await operator.operatorOffer({});
  expect(before).toEqual({
    published: true,
    offer: await client.offer(undefined),
    cell_commit: cellPin.commit,
  });
  if (!before.published) throw new Error("expected a published offer");
  expect(SandboxOfferSchema.parse(before.offer)).toEqual(before.offer);
  expect(before.offer).toMatchObject({ enabled: true, draining: false, kinds: ["check"] });
  await operator.drain({ draining: true });
  expect(await operator.operatorOffer({})).toMatchObject({ offer: { draining: true } });
  expect(await operator.list(undefined)).toEqual([]);
  clients = [];
  expect(await operator.operatorOffer({})).toEqual({ published: false, reason: "disabled" });
});

test("Cell enforces claim scope and validates the original input", async () => {
  await start();
  const foreign = await client
    .acquire({ ...acquire, client: "other" })
    .catch((error: unknown) => error);
  expect(foreign).toMatchObject({ code: "FORBIDDEN" });
  const invalid = await client
    .acquire({ ...acquire, extra: true })
    .catch((error: unknown) => error);
  expect(invalid).toMatchObject({ code: "BAD_REQUEST" });
});

test("the bridge signs only the requested verb and uses the shared clock", async () => {
  const { service } = await start();
  const bearer = service.clientBearer("ci", "sandbox.offer");
  const [claims, signature] = bearer.split(".");
  expect(JSON.parse(Buffer.from(claims!, "base64url").toString("utf8"))).toEqual({
    v: 1,
    iss: "llamactl-local",
    aud: "cell:sandbox-control",
    node: "configured-node",
    client: "ci",
    verbs: ["sandbox.offer"],
    iat: clock,
    exp: clock + 60,
  });
  const payload = service.clientBearer("ci", "sandbox.events").split(".")[0]!;
  expect(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))).toMatchObject({
    verbs: ["sandbox.events"],
    exp: clock + 900,
  });
  expect(await service.control.list({ bearer, input: {} })).toMatchObject({
    ok: false,
    error: { code: "FORBIDDEN" },
  });
  const changed = Buffer.from(signature!, "base64url");
  changed[0] = changed[0]! ^ 1;
  const tampered = `${claims!}.${changed.toString("base64url")}`;
  expect(await service.control.offer({ bearer: tampered, input: {} })).toMatchObject({
    ok: false,
    error: { code: "UNAUTHORIZED" },
  });
});

test("live client changes affect minted and previously minted credentials", async () => {
  const { service } = await start();
  const bearer = service.clientBearer("ci", "sandbox.offer");
  const newest = { ...initialClient, id: "new", tokenHash: hashToken("new") };
  clients = [newest];
  expect(service.clientIds()).toEqual(["new"]);
  expect(await service.control.offer({ bearer, input: {} })).toMatchObject({
    ok: false,
    error: { code: "UNAUTHORIZED" },
  });
  const active = service.clientBearer("new", "sandbox.offer");
  expect(await service.control.offer({ bearer: active, input: {} })).toMatchObject({ ok: true });
});

test("Linux inventory failures reject startup and allow an explicit later start", async () => {
  const failure = await start(() => {
    throw new Error("inventory unavailable");
  }).catch((error: unknown) => error);
  expect(failure).toMatchObject({ message: "inventory unavailable" });
  await start();
  expect(await client.list(undefined)).toEqual([]);
});

test("podman inventory mirrors flags and environment and rejects failed spawns", async () => {
  const uid = process.getuid?.();
  const runtime = `/run/user/${String(uid)}`;
  const ids = await liveLeaseIds("linux", settings, () =>
    listPodmanContainerNames(settings, (executable, args, options) => {
      expect(executable).toBe(settings.podman.path);
      expect(args).toEqual([
        "--root",
        join(settings.cellRoot, "podman/root"),
        "--runroot",
        `${runtime}/cell-podman`,
        "ps",
        "-a",
        "--format",
        "{{.Names}}",
      ]);
      expect(options).toEqual({
        timeout: 10000,
        encoding: "utf8",
        env: {
          HOME: settings.podman.home,
          XDG_CONFIG_HOME: settings.podman.configHome,
          CONTAINERS_CONF: settings.podman.containersConfig,
          PATH: "/usr/bin:/bin",
          XDG_RUNTIME_DIR: runtime,
          DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
        },
      });
      return Promise.resolve({ stdout: "cell-one\nother\ncell-two\n" });
    }),
  );
  expect(ids).toEqual(new Set(["one", "two"]));
  const timeout = new Error("timeout");
  expect(
    await listPodmanContainerNames(settings, () => Promise.reject(timeout)).catch(
      (error: unknown) => error,
    ),
  ).toMatchObject({ message: "Could not list sandbox containers", cause: timeout });
  const failed = Object.assign(new Error("exit 1"), { code: 1, stdout: "cell-one\n" });
  expect(
    await listPodmanContainerNames(settings, () => Promise.reject(failed)).catch(
      (error: unknown) => error,
    ),
  ).toMatchObject({ message: "Could not list sandbox containers", cause: failed });
  expect(
    await liveLeaseIds("darwin", settings, () => {
      throw new Error("unexpected inventory");
    }),
  ).toEqual(new Set());
});

// Kills: synchronous inventory blocks the timer that lets the child finish.
test("podman inventory leaves the event loop free while the command runs", async () => {
  const path = join(root, "fake-podman");
  writeFileSync(
    path,
    `#!/bin/sh
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if [ -f "$HOME/inventory-ready" ]; then
    printf 'cell-fixture\\nother\\n'
    exit 0
  fi
  sleep 0.1
done
exit 1
`,
    { mode: 0o700 },
  );
  const timer = setTimeout(() => {
    writeFileSync(join(root, "inventory-ready"), "");
  }, 10);
  try {
    const podman = { ...settings.podman, path, home: root };
    expect(await liveLeaseIds("linux", { ...settings, podman })).toEqual(new Set(["fixture"]));
  } finally {
    clearTimeout(timer);
  }
});

test("exec token key reader keeps binary content and rejects unsafe key files", async () => {
  const bytes = randomBytes(4096);
  const privateKey = join(root, "private.key");
  const publicKey = join(root, "insecure.key");
  const symlink = join(root, "linked.key");
  const shortKey = join(root, "short.key");
  const longKey = join(root, "long.key");
  writeFileSync(privateKey, bytes, { mode: 0o600 });
  writeFileSync(publicKey, randomBytes(32), { mode: 0o644 });
  symlinkSync(privateKey, symlink);
  writeFileSync(shortKey, randomBytes(16), { mode: 0o600 });
  writeFileSync(longKey, randomBytes(4097), { mode: 0o600 });
  expect(Buffer.from(await readExecTokenKey(privateKey))).toEqual(bytes);
  const cases = [
    [publicKey, "Exec token key file must be a private regular file owned by the node user"],
    [symlink, "Could not open exec token key file"],
    [shortKey, "Exec token key must contain 32 to 4096 bytes"],
    [longKey, "Exec token key must contain 32 to 4096 bytes"],
  ] as const;
  for (const [path, message] of cases) {
    expect(await readExecTokenKey(path).catch((error: unknown) => error)).toMatchObject({
      message,
    });
  }
});

test("close is idempotent and leaves a closed control plane unavailable", async () => {
  const instance = await start();
  const closing = instance.close();
  expect(instance.close()).toBe(closing);
  await closing;
  expect(await client.offer(undefined).catch((error: unknown) => error)).toMatchObject({
    code: "INTERNAL_SERVER_ERROR",
  });
});

// Kills: key-isfile
test("exec token key reader refuses a private directory", async () => {
  expect(await readExecTokenKey(root).catch((error: unknown) => error)).toMatchObject({
    message: "Exec token key file must be a private regular file owned by the node user",
  });
});

// Kills: key-owner
test("exec token key reader refuses a private file owned by another uid", async () => {
  const path = settings.execTokenKeyFile;
  const getuid = spyOn(process, "getuid").mockReturnValue(statSync(path).uid + 1);
  try {
    expect(await readExecTokenKey(path).catch((error: unknown) => error)).toMatchObject({
      message: "Exec token key file must be a private regular file owned by the node user",
    });
  } finally {
    getuid.mockRestore();
  }
});

// Kills: sweep-disabled, overlapping sweeps, and teardown before the pending sweep.
test("the sweep timer serializes work and close waits for the final sweep", async () => {
  jest.useFakeTimers();
  const pending = Promise.withResolvers<undefined>();
  const sweep = mock(() => pending.promise);
  const close = mock(() => Promise.resolve());
  const stop = startSandboxSweep({ sweep }, 10, close);
  try {
    jest.advanceTimersByTime(10);
    expect(sweep).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(40);
    expect(sweep).toHaveBeenCalledTimes(1);

    const stopping = stop();
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
    pending.resolve(undefined);
    await stopping;
    expect(close).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(40);
    expect(sweep).toHaveBeenCalledTimes(1);
  } finally {
    pending.resolve(undefined);
    await stop();
    jest.useRealTimers();
  }
});

function leasingBackend(cleanup: () => Promise<void>): IsolationBackend {
  const workspaces = join(root, "workspaces");
  mkdirSync(workspaces);
  const unit: IsolationUnit = {
    workspaceApplier: {
      inspect: () => Promise.resolve([]),
      removeEntries: () => Promise.resolve(),
      installEntries: () => Promise.resolve(),
    },
    kill: () => Promise.resolve(),
    cleanup,
    spawn: () => Promise.reject(new Error("unexpected spawn")),
  };
  return {
    ...backend,
    createWorkspace(id): Promise<string> {
      const path = join(workspaces, id);
      mkdirSync(path);
      return Promise.resolve(path);
    },
    createLease: () => Promise.resolve(unit),
    measureWorkspaceTree: () => Promise.resolve({ bytes: 0, inodes: 1 }),
    removeWorkspaceTree: () => Promise.resolve(),
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(10);
  }
}

type LiveBlock = () => EnabledSettings | { enabled: false } | undefined;

async function startLeasing(
  cleanup: () => Promise<void>,
  liveBlock: LiveBlock,
  liveSettings: () => EnabledSettings | { enabled: false } = () => settings,
): Promise<{ service: NonNullable<typeof started>["service"]; leaseId: string }> {
  started = await createSandboxService({
    settings,
    liveSettings,
    liveClients: () => clients,
    liveBlock,
    nodeName: "default-node",
    backends: [leasingBackend(cleanup)],
    platform: "linux",
    epochSeconds,
    listContainerNames: () => [],
    sweepIntervalMs: 10,
    hostFacts: createMeasuredHostFacts({
      platform: "linux",
      diskPaths: [root],
      readMeminfo: () => "MemAvailable: 33554432 kB\nSwapTotal: 400 kB\nSwapFree: 400 kB\n",
      loadavg: () => [1, 1, 1],
      statfs: () => ({ bsize: 4096, bavail: 26_214_400, files: 100, ffree: 50 }),
      guardBand: () => "open",
    }),
  });
  const { service } = started;
  const granted = await service.control.acquire({
    bearer: service.clientBearer("ci", "sandbox.acquire"),
    input: acquire,
  });
  expect(granted).toMatchObject({ ok: true, data: { ok: true } });
  return { service, leaseId: granted.ok && granted.data.ok ? granted.data.leaseId : "" };
}

// Kills: a revoked client's lease keeping its unit and pool slot until the lease expires.
test("the sweep releases the leases of a client that stays out of the live client list", async () => {
  const cleanup = mock(() => Promise.resolve());
  const ops = { ...initialClient, id: "ops", tokenHash: hashToken("ops") };
  clients = [initialClient, ops];
  const { service, leaseId } = await startLeasing(cleanup, () => ({ ...settings, clients }));
  await Bun.sleep(50);
  expect(cleanup).not.toHaveBeenCalled();

  clients = [ops];
  await until(() => cleanup.mock.calls.length > 0);
  clients = [initialClient, ops];
  const listed = await service.control.list({
    bearer: service.clientBearer("ci", "sandbox.list"),
    input: {},
  });
  expect(listed).toMatchObject({ ok: true, data: [{ leaseId, state: "released" }] });
}, 10_000);

// Kills: an unparseable agent.yaml, which empties the live client list, ending every lease.
test("the sweep keeps every lease while agent.yaml cannot be read", async () => {
  const cleanup = mock(() => Promise.resolve());
  const { service, leaseId } = await startLeasing(cleanup, () =>
    clients.length === 0 ? undefined : { ...settings, clients },
  );
  clients = [];
  await Bun.sleep(200);
  expect(cleanup).not.toHaveBeenCalled();
  clients = [initialClient];
  const listed = await service.control.list({
    bearer: service.clientBearer("ci", "sandbox.list"),
    input: {},
  });
  expect(listed).toMatchObject({ ok: true, data: [{ leaseId, state: "active" }] });
}, 10_000);

// Kills: `enabled: false`, the live kill path, leaving every client's leases to run on.
test("the sweep releases every lease once the block is disabled", async () => {
  const cleanup = mock(() => Promise.resolve());
  let enabled = true;
  const live = (): EnabledSettings | { enabled: false } =>
    enabled ? { ...settings, clients } : { enabled: false };
  const { service, leaseId } = await startLeasing(cleanup, live, live);
  enabled = false;
  clients = [];
  await until(() => cleanup.mock.calls.length > 0);
  enabled = true;
  clients = [initialClient];
  const listed = await service.control.list({
    bearer: service.clientBearer("ci", "sandbox.list"),
    input: {},
  });
  expect(listed).toMatchObject({ ok: true, data: [{ leaseId, state: "released" }] });
}, 10_000);
