import { expect, mock, test } from "bun:test";

import type { SandboxService } from "../src/sandbox/service.js";

import { createBridgeCredential } from "../src/sandbox/bridge-credential.js";
import { createRevokedClientReaper } from "../src/sandbox/revoked-clients.js";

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

function fixture(initial: readonly string[]): {
  live: { ids: readonly string[] };
  leases: Map<string, Lease[]>;
  bridge: { clientBearer: (id: string, procedure: string) => string; releasing: Set<string> };
  control: {
    list: ReturnType<typeof mock<Control["list"]>>;
    release: ReturnType<typeof mock<Control["release"]>>;
  };
  reaper: ReturnType<typeof createRevokedClientReaper>;
} {
  const live = { ids: initial };
  const leases = new Map<string, Lease[]>();
  const bridge = {
    clientBearer: (id: string, procedure: string): string => `${id}:${procedure}`,
    releasing: new Set<string>(),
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
  const reaper = createRevokedClientReaper(control, bridge, () => live.ids);
  return { live, leases, bridge, control, reaper };
}

function released(control: ReturnType<typeof fixture>["control"]): unknown[] {
  return control.release.mock.calls.map(([request]) => request);
}

test("a client that stays out of the live list on two passes has its active leases released", async () => {
  const { live, leases, bridge, control, reaper } = fixture(["ci", "ops"]);
  leases.set("ci", [lease("ci", "lease-active"), lease("ci", "lease-done", "expired")]);
  await reaper.reap();
  live.ids = ["ops"];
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

// Kills: ending leases on one unreadable agent.yaml read, such as an in-place edit.
test("a client that is back before the second pass keeps its leases", async () => {
  const { live, leases, bridge, control, reaper } = fixture(["ci"]);
  leases.set("ci", [lease("ci", "lease-active")]);
  live.ids = [];
  await reaper.reap();
  live.ids = ["ci"];
  await reaper.reap();
  await reaper.reap();
  expect(control.list).not.toHaveBeenCalled();
  expect(bridge.releasing).toEqual(new Set());
});

// Kills: a grant that a revoked client's queued acquire receives after the first release pass.
test("later passes release leases a revoked client gains, until it is live again", async () => {
  const { live, leases, bridge, control, reaper } = fixture(["ci"]);
  live.ids = [];
  await reaper.reap();
  await reaper.reap();
  expect(released(control)).toEqual([]);
  leases.set("ci", [lease("ci", "lease-late")]);
  await reaper.reap();
  expect(released(control)).toEqual([
    { bearer: "ci:sandbox.release", input: { leaseId: "lease-late" } },
  ]);
  live.ids = ["ci"];
  await reaper.reap();
  expect(bridge.releasing).toEqual(new Set());
  expect(control.list).toHaveBeenCalledTimes(2);
});

test("a failed lease list is retried on the next pass", async () => {
  const { live, leases, control, reaper } = fixture(["ci"]);
  leases.set("ci", [lease("ci", "lease-active")]);
  live.ids = [];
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
