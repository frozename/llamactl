import { expect, mock, test } from "bun:test";

import type { SandboxService } from "../src/sandbox/service.js";

import { createBridgeCredential } from "../src/sandbox/bridge-credential.js";
import {
  createRevokedClientReaper,
  sweepThenReap,
  whileClientLive,
} from "../src/sandbox/revoked-clients.js";

type Control = Pick<SandboxService["control"], "list" | "release">;
type Lease = Extract<Awaited<ReturnType<Control["list"]>>, { ok: true }>["data"][number];

function lease(client: string, leaseId: string, state: Lease["state"] = "active"): Lease {
  return {
    leaseId,
    node: "fixture",
    expiresAt: 120,
    kind: "check",
    class: "check-standard",
    flavour: "linux-container",
    workspaceKey: "project",
    limits: { memGiB: 6, cpuPct: 100, pids: 1024, timeoutS: 900, outputMaxBytes: 1024 },
    client,
    tag: "check",
    createdAt: 60,
    preemptible: false,
    state,
  };
}

type Configured = readonly { id: string; tokenHash: string }[] | undefined;

function clients(...ids: string[]): Configured {
  return ids.map((id) => ({ id, tokenHash: `hash-${id}` }));
}

function fixture(initial: Configured): {
  live: { clients: Configured };
  leases: Map<string, Lease[]>;
  bridge: {
    clientBearer: (id: string, procedure: string) => string;
    releasing: Set<string>;
    minted: Set<string>;
  };
  control: {
    list: ReturnType<typeof mock<Control["list"]>>;
    release: ReturnType<typeof mock<Control["release"]>>;
  };
  reaper: ReturnType<typeof createRevokedClientReaper>;
} {
  const live = { clients: initial };
  const leases = new Map<string, Lease[]>();
  const minted = new Set<string>();
  const bridge = {
    clientBearer: (id: string, procedure: string): string => {
      minted.add(id);
      return `${id}:${procedure}`;
    },
    releasing: new Set<string>(),
    minted,
  };
  const control = {
    list: mock<Control["list"]>(({ bearer }) => {
      const client = bearer?.split(":")[0] ?? "";
      return Promise.resolve({ ok: true, data: leases.get(client) ?? [] });
    }),
    release: mock<Control["release"]>(({ bearer, input }) => {
      const client = bearer?.split(":")[0] ?? "";
      const { leaseId } = input as { leaseId: string };
      for (const entry of leases.get(client) ?? []) {
        if (entry.leaseId === leaseId) entry.state = "released";
      }
      return Promise.resolve({ ok: true, data: { released: true } });
    }),
  };
  const reaper = createRevokedClientReaper(control, bridge, () => live.clients);
  return { live, leases, bridge, control, reaper };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(1);
  }
}

function released(control: ReturnType<typeof fixture>["control"]): unknown[] {
  return control.release.mock.calls.map(([request]) => request);
}

test("a client that stays out of the live list on two passes has its active leases released", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-active"), lease("ci", "lease-done", "expired")]);
  await reaper.reap();
  live.clients = clients("ops");
  await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
  expect(bridge.releasing).toEqual(new Set());
  await reaper.reap();
  expect(bridge.releasing).toEqual(new Set(["ci"]));
  expect(control.list.mock.calls.map(([request]) => request)).toEqual([
    { bearer: "ci:sandbox.list", input: {} },
  ]);
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-active" } },
  ]);
});

// Kills: ending leases on one read that omits a client, such as a partly written agent.yaml.
test("a client that is back before the second pass keeps its leases", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-active")]);
  live.clients = clients("ops");
  await reaper.reap();
  live.clients = clients("ci", "ops");
  await reaper.reap();
  await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
  expect(bridge.releasing).toEqual(new Set());
});

// Kills: a grant that a revoked client's queued acquire receives after the first release pass.
test("later passes release leases a revoked client gains, until it is live again", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ci", "ops"));
  live.clients = clients("ops");
  await reaper.reap();
  await reaper.reap();
  expect(released(control)).toEqual([]);
  leases.set("ci", [lease("ci", "lease-late")]);
  await reaper.reap();
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-late" } },
  ]);
  live.clients = clients("ci", "ops");
  await reaper.reap();
  expect(bridge.releasing).toEqual(new Set());
  expect(control.list).toHaveBeenCalledTimes(2);
});

test("a failed lease list is retried on the next pass", async () => {
  const { live, leases, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-active")]);
  live.clients = clients("ops");
  await reaper.reap();
  const warn = mock(() => undefined);
  const original = console.warn;
  console.warn = warn;
  try {
    control.list.mockImplementationOnce(() =>
      Promise.resolve({
        ok: false,
        error: { code: "INTERNAL_SERVER_ERROR", message: "Internal error" },
      }),
    );
    await reaper.reap();
  } finally {
    console.warn = original;
  }
  expect(released(control)).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(1);
  await reaper.reap();
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-active" } },
  ]);
});

// Kills: a YAML typo anywhere in agent.yaml ending every client's leases.
test("passes whose read of agent.yaml fails release nothing", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-ci")]);
  leases.set("ops", [lease("ops", "lease-ops")]);
  live.clients = undefined;
  for (let pass = 0; pass < 5; pass += 1) await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
  expect(bridge.releasing).toEqual(new Set());
  live.clients = clients("ci", "ops");
  await reaper.reap();
  await reaper.reap();
  expect(released(control)).toEqual([]);
});

test("a failed read between two reads that omit a client does not reset its count", async () => {
  const { live, leases, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-active")]);
  live.clients = clients("ops");
  await reaper.reap();
  live.clients = undefined;
  await reaper.reap();
  await reaper.reap();
  expect(released(control)).toEqual([]);
  live.clients = clients("ops");
  await reaper.reap();
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-active" } },
  ]);
});

// Kills: `enabled: false`, the live kill path, leaving leases to run until they expire.
test("a disabled block releases every client's leases on its second pass", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-ci")]);
  leases.set("ops", [lease("ops", "lease-ops")]);
  live.clients = [];
  await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
  await reaper.reap();
  expect(bridge.releasing).toEqual(new Set(["ci", "ops"]));
  expect(new Set(released(control))).toEqual(
    new Set([
      { bearer: "ci:sandbox.release", input: { leaseId: "lease-ci" } },
      { bearer: "ops:sandbox.release", input: { leaseId: "lease-ops" } },
    ]),
  );
});

test("a reaper created while agent.yaml cannot be read learns clients from the next read", async () => {
  const { live, leases, control, reaper } = fixture(undefined);
  leases.set("ci", [lease("ci", "lease-active")]);
  live.clients = clients("ci", "ops");
  await reaper.reap();
  live.clients = clients("ops");
  await reaper.reap();
  await reaper.reap();
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-active" } },
  ]);
});

// Kills: `revoke ci && issue ci` leaving the old credential's leases running under the same id.
test("a credential replaced under the same id has that id's leases released once", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-old")]);
  live.clients = [
    { id: "ci", tokenHash: "hash-ci-new" },
    { id: "ops", tokenHash: "hash-ops" },
  ];
  await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
  await reaper.reap();
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-old" } },
  ]);
  expect(bridge.releasing).toEqual(new Set());
  leases.get("ci")?.push(lease("ci", "lease-new"));
  await reaper.reap();
  await reaper.reap();
  expect(released(control)).toHaveLength(1);
});

test("a credential restored before the second pass keeps its leases", async () => {
  const { live, leases, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-active")]);
  live.clients = [
    { id: "ci", tokenHash: "hash-ci-new" },
    { id: "ops", tokenHash: "hash-ops" },
  ];
  await reaper.reap();
  live.clients = clients("ci", "ops");
  await reaper.reap();
  await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
});

test("a client revoked and issued again between two passes has its old leases released", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ci", "ops"));
  leases.set("ci", [lease("ci", "lease-old")]);
  live.clients = clients("ops");
  await reaper.reap();
  live.clients = [
    { id: "ci", tokenHash: "hash-ci-new" },
    { id: "ops", tokenHash: "hash-ops" },
  ];
  await reaper.reap();
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-old" } },
  ]);
  expect(bridge.releasing).toEqual(new Set());
});

// Kills: a client configured after one pass and revoked before the next never being reaped.
test("a client that was only seen through a minted credential is reaped once it is gone", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ops"));
  await reaper.reap();
  live.clients = clients("ci", "ops");
  bridge.clientBearer("ci", "sandbox.acquire");
  leases.set("ci", [lease("ci", "lease-brief")]);
  live.clients = clients("ops");
  await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
  await reaper.reap();
  expect(bridge.releasing).toEqual(new Set(["ci"]));
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-brief" } },
  ]);
});

test("a client seen through a minted credential and still configured is left alone", async () => {
  const { live, leases, bridge, control, reaper } = fixture(clients("ops"));
  await reaper.reap();
  live.clients = clients("ci", "ops");
  bridge.clientBearer("ci", "sandbox.acquire");
  leases.set("ci", [lease("ci", "lease-active")]);
  for (let pass = 0; pass < 3; pass += 1) await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
});

// Kills: an events stream on a replaced credential running on, since its id never leaves the list.
test("a confirmed revocation or replacement ends only that client's open event streams", async () => {
  const { live, reaper } = fixture(clients("ci", "ops", "qa"));
  const ids = (): readonly string[] => ["ci", "ops", "qa"];
  const ci = whileClientLive(ids, "ci", undefined);
  const ops = whileClientLive(ids, "ops", undefined);
  const qa = whileClientLive(ids, "qa", undefined);
  try {
    live.clients = [
      { id: "ci", tokenHash: "hash-ci-new" },
      { id: "ops", tokenHash: "hash-ops" },
    ];
    await reaper.reap();
    expect([ci.signal.aborted, ops.signal.aborted, qa.signal.aborted]).toEqual([
      false,
      false,
      false,
    ]);
    await reaper.reap();
    expect([ci.signal.aborted, ops.signal.aborted, qa.signal.aborted]).toEqual([true, false, true]);
  } finally {
    ci.stop();
    ops.stop();
    qa.stop();
  }
});

// Kills: container stops for a revoked client running one after another.
test("a pass releases every lease of every revoked client at once", async () => {
  const { live, leases, control, reaper } = fixture(clients("ci", "ops", "qa"));
  leases.set("ci", [lease("ci", "lease-1"), lease("ci", "lease-2")]);
  leases.set("ops", [lease("ops", "lease-3")]);
  live.clients = clients("qa");
  await reaper.reap();
  const stopped = Promise.withResolvers<undefined>();
  control.release.mockImplementation(async () => {
    await stopped.promise;
    return { ok: true, data: { released: true } };
  });
  const pass = reaper.reap();
  await until(() => control.release.mock.calls.length === 3);
  stopped.resolve(undefined);
  await pass;
});

test("a pass whose lease list throws resolves and warns", async () => {
  const { live, control, reaper } = fixture(clients("ci", "ops"));
  live.clients = clients("ops");
  await reaper.reap();
  control.list.mockImplementationOnce(() => Promise.reject(new Error("store closed")));
  const warn = mock(() => undefined);
  const original = console.warn;
  console.warn = warn;
  try {
    expect(await reaper.reap()).toBeUndefined();
  } finally {
    console.warn = original;
  }
  expect(warn).toHaveBeenCalledTimes(1);
});

// Kills: Cell's lease expiry waiting behind a revoked client's container stops, or skipped.
test("a sweep pass runs Cell's sweep before the reap and despite its failure", async () => {
  const order: string[] = [];
  const reaped = Promise.withResolvers<undefined>();
  const reaper = {
    reap: async (): Promise<void> => {
      order.push("reap");
      await reaped.promise;
    },
  };
  const swept = { sweep: mock(() => Promise.resolve(order.push("sweep")).then(() => undefined)) };
  const pass = sweepThenReap(swept, reaper);
  await until(() => order.length === 2);
  expect(order).toEqual(["sweep", "reap"]);
  reaped.resolve(undefined);
  await pass;

  const failing = { sweep: (): Promise<void> => Promise.reject(new Error("sweep failed")) };
  order.length = 0;
  expect(await sweepThenReap(failing, reaper).catch((error: unknown) => error)).toMatchObject({
    message: "sweep failed",
  });
  expect(order).toEqual(["reap"]);
});

test("the bridge keeps accepting in-process credentials for clients it is releasing", () => {
  let live: readonly string[] = ["ci"];
  const bridge = createBridgeCredential(
    "fixture",
    () => live,
    () => 100,
  );
  const [key] = bridge.controlKeys;
  expect(key?.clients).toEqual(["ci"]);
  live = [];
  expect(key?.clients).toEqual([]);
  bridge.releasing.add("ci");
  expect(key?.clients).toEqual(["ci"]);
  live = ["ci", "ops"];
  expect(key?.clients).toEqual(["ci", "ops"]);
});

test("the bridge records each client it mints a credential for", () => {
  const bridge = createBridgeCredential(
    "fixture",
    () => ["ci", "ops"],
    () => 100,
  );
  expect(bridge.minted).toEqual(new Set());
  bridge.clientBearer("ci", "sandbox.acquire");
  bridge.clientBearer("ci", "sandbox.events");
  expect(bridge.minted).toEqual(new Set(["ci"]));
});
