/* eslint-disable @typescript-eslint/require-await -- Test doubles implement async probe contracts without artificial scheduling. */
import { describe, expect, it, setSystemTime } from "bun:test";

import type {
  FleetJournalEntry,
  FleetPressureStatusEntry,
  FleetSlotProgressEntry,
  FleetSnapshotEntry,
  FleetSourceStaleEntry,
  FleetTickErrorEntry,
  FleetTransitionEntry,
  MoveProposal,
  NodeMemSnapshot,
  WorkloadSnapshot,
} from "../src/types.js";
import type { WorkloadTarget } from "../src/workload-probe.js";

import { startSupervisorLoop } from "../src/loop.js";
import { MigrationController, type NodeSnapshot } from "../src/migration-controller.js";

const FAKE_NODE_MEM: NodeMemSnapshot = {
  free_mb: 1031,
  active_mb: 912,
  inactive_mb: 839,
  wired_mb: 320,
  compressor_mb: 100,
  swap_in: 0,
  swap_out: 0,
};

const TARGET: WorkloadTarget = {
  name: "qwen-host",
  endpoint: "http://127.0.0.1:8090",
  kind: "ModelHost",
  priority: 50,
};

function makeReachableLocal(t: WorkloadTarget): WorkloadSnapshot {
  return {
    name: t.name,
    kind: t.kind,
    endpoint: t.endpoint,
    priority: t.priority ?? 50,
    rss_mb: null,
    request_rate_5m: null,
    error_rate_5m: 0,
    p50_ms: 10,
    p95_ms: 10,
    models: [],
    reachable: true,
    consecutiveErrors: 0,
  };
}

describe("startSupervisorLoop", () => {
  it("emits fleet-pressure-status while HIGH at the configured cadence", async () => {
    const entries: FleetJournalEntry[] = [];
    let tickCount = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (tickCount++ >= 7) handle.stop();
        return { ...FAKE_NODE_MEM, free_mb: 100, compressor_mb: 4000 };
      },
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (entry) => entries.push(entry),
      pressureStatusEveryTicks: 2,
    });
    await handle.done;

    const statuses = entries.filter(
      (e): e is FleetPressureStatusEntry => e.kind === "fleet-pressure-status",
    );
    expect(statuses.length).toBeGreaterThanOrEqual(2);
    const status = statuses[0];
    expect(status).toBeDefined();
    if (!status) throw new Error("expected pressure status");
    expect(status.state).toBe("HIGH");
    expect(status.free_mb).toBe(100);
    expect(status.durationMs).toBeGreaterThanOrEqual(0);
    expect(status.consecutiveClearTicks).toBe(0);
  });

  it("resets ticksInHigh on HIGH->NORMAL clear", async () => {
    const entries: FleetJournalEntry[] = [];
    let tickCount = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        tickCount++;
        if (tickCount >= 11) handle.stop();
        if (tickCount <= 3 || tickCount >= 9)
          return { ...FAKE_NODE_MEM, free_mb: 100, compressor_mb: 4000 };
        return FAKE_NODE_MEM;
      },
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (entry) => entries.push(entry),
      pressureStatusEveryTicks: 2,
    });
    await handle.done;

    const transitions = entries.filter(
      (e): e is FleetTransitionEntry => e.kind === "fleet-transition" && e.subjectKind === "node",
    );
    expect(transitions).toHaveLength(3); // NORMAL->HIGH, HIGH->NORMAL, NORMAL->HIGH
  });

  const isTransition = (entry: FleetJournalEntry): entry is FleetTransitionEntry =>
    entry.kind === "fleet-transition";
  it("one tick emits fleet-snapshot + fleet-heartbeat to writeJournal", async () => {
    const entries: FleetJournalEntry[] = [];
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [TARGET],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => makeReachable(t),
      writeJournal: (entry) => entries.push(entry),
    });
    await handle.done;
    const kinds = entries.map((e) => e.kind);
    expect(kinds).toContain("fleet-snapshot");
    expect(kinds).toContain("fleet-heartbeat");
  });

  it("logs fleet-slot-progress per workload when --log-slot-progress is on", async () => {
    const entries: FleetJournalEntry[] = [];
    const slotsFetch = (async (url: string) =>
      url.endsWith("/slots")
        ? new Response(JSON.stringify([{ id: 0, state: 1, n_past: 2048, n_decoded: 64 }]), {
            status: 200,
          })
        : new Response("", { status: 404 })) as unknown as typeof globalThis.fetch;
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [TARGET],
      fetch: slotsFetch,
      logSlotProgress: true,
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (entry) => entries.push(entry),
    });
    await handle.done;
    const progress = entries.filter(
      (e): e is FleetSlotProgressEntry => e.kind === "fleet-slot-progress",
    );
    expect(progress).toHaveLength(1);
    expect(progress[0]?.workload).toBe(TARGET.name);
    expect(progress[0]?.available).toBe(true);
    expect(progress[0]?.slots[0]).toEqual({
      id: 0,
      state: 1,
      processing: true,
      nPast: 2048,
      nDecoded: 64,
    });
  });

  it("emits no fleet-slot-progress when the flag is off", async () => {
    const entries: FleetJournalEntry[] = [];
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [TARGET],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (entry) => entries.push(entry),
    });
    await handle.done;
    expect(entries.some((e) => e.kind === "fleet-slot-progress")).toBe(false);
  });

  it("holds a completion wedge in the real loop when /slots shows a busy server", async () => {
    const snapshots: FleetSnapshotEntry[] = [];
    let completionCalls = 0;
    const fetch = (async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith("/health")) return new Response("ok", { status: 200 });
      if (url.endsWith("/v1/models"))
        return new Response(JSON.stringify({ data: [{ id: "granite-judge" }] }), { status: 200 });
      if (url.endsWith("/slots"))
        return new Response(
          JSON.stringify([{ id: 0, state: 1, is_processing: true, n_past: 4096, n_decoded: 256 }]),
          { status: 200 },
        );
      if (url.endsWith("/v1/chat/completions") && init?.method === "POST") {
        completionCalls++;
        if (completionCalls <= 5) {
          await Bun.sleep(10);
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
          });
        }
        throw new Error("completion timed out");
      }
      return new Response("", { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [
        {
          ...TARGET,
          endpoint: "http://127.0.0.1:8090",
          completionProbe: {
            path: "/v1/chat/completions",
            prompt: "ping",
            maxTokens: 1,
            timeoutMs: 1,
            everyNTicks: 1,
            minSamples: 5,
            k: 3,
          },
        },
      ],
      fetch,
      probeNodeMem: async () => FAKE_NODE_MEM,
      writeJournal: (entry) => {
        void entry;
      },
      onTick: (snapshot) => {
        snapshots.push(snapshot);
        if (snapshots.length >= 6) handle.stop();
      },
    });
    await handle.done;

    const completionProbe = snapshots.at(-1)?.workloads[0]?.completionProbe;
    expect(completionProbe).toMatchObject({
      ran: true,
      ok: false,
      consecutiveFailures: 0,
      reason: "busy",
    });
    expect(completionProbe?.effectiveTimeoutMs).toBeGreaterThan(1);
  });

  it("widens timeout for long-but-ok completion probes in the real loop", async () => {
    const snapshots: FleetSnapshotEntry[] = [];
    let completionCalls = 0;
    const fetch = (async (url: string): Promise<Response> => {
      if (url.endsWith("/health")) return new Response("ok", { status: 200 });
      if (url.endsWith("/v1/models"))
        return new Response(JSON.stringify({ data: [{ id: "omlx-judge" }] }), { status: 200 });
      if (url.endsWith("/slots")) return new Response("not found", { status: 404 });
      if (url.endsWith("/v1/chat/completions")) {
        completionCalls++;
        // Advance the frozen clock by an exact latency so the samples do not depend on scheduler jitter.
        setSystemTime(new Date(Date.now() + (completionCalls === 6 ? 50 : 10)));
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
        });
      }
      return new Response("", { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    setSystemTime(new Date(1_700_000_000_000));
    try {
      const handle = startSupervisorLoop({
        node: "local",
        intervalMs: 1,
        workloads: [
          {
            ...TARGET,
            endpoint: "http://127.0.0.1:8090",
            completionProbe: {
              path: "/v1/chat/completions",
              prompt: "ping",
              maxTokens: 1,
              timeoutMs: 1,
              everyNTicks: 1,
              minSamples: 5,
              k: 3,
            },
          },
        ],
        fetch,
        probeNodeMem: async () => FAKE_NODE_MEM,
        writeJournal: (entry) => {
          void entry;
        },
        onTick: (snapshot) => {
          snapshots.push(snapshot);
          if (snapshots.length >= 7) handle.stop();
        },
      });
      await handle.done;
    } finally {
      setSystemTime();
    }

    const sixth = snapshots[5]?.workloads[0]?.completionProbe;
    const seventh = snapshots[6]?.workloads[0]?.completionProbe;
    expect(sixth?.ok).toBe(true);
    expect(sixth?.consecutiveFailures).toBe(0);
    expect(sixth?.latencyMs).toBe(50);
    expect(sixth?.effectiveTimeoutMs).toBe(30);
    expect(seventh?.effectiveTimeoutMs).toBe(150);
  });

  it("holds a completion network failure in the real loop when /slots is unavailable", async () => {
    const snapshots: FleetSnapshotEntry[] = [];
    const fetch = (async (url: string): Promise<Response> => {
      if (url.endsWith("/health")) return new Response("ok", { status: 200 });
      if (url.endsWith("/v1/models"))
        return new Response(JSON.stringify({ data: [{ id: "omlx-judge" }] }), { status: 200 });
      if (url.endsWith("/slots")) return new Response("not found", { status: 404 });
      if (url.endsWith("/v1/chat/completions")) throw new Error("network timeout");
      return new Response("", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [
        {
          ...TARGET,
          endpoint: "http://127.0.0.1:8090",
          completionProbe: {
            path: "/v1/chat/completions",
            prompt: "ping",
            maxTokens: 1,
            timeoutMs: 1,
            everyNTicks: 1,
          },
        },
      ],
      fetch,
      probeNodeMem: async () => FAKE_NODE_MEM,
      writeJournal: (entry) => {
        void entry;
      },
      onTick: (snapshot) => {
        snapshots.push(snapshot);
      },
    });
    await handle.done;

    expect(snapshots[0]?.workloads[0]?.completionProbe).toMatchObject({
      ran: true,
      ok: false,
      status: null,
      consecutiveFailures: 0,
    });
  });

  it("snapshot carries node_mem + workload payload", async () => {
    const entries: FleetJournalEntry[] = [];
    const handle = startSupervisorLoop({
      node: "mac-mini",
      once: true,
      workloads: [TARGET],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => makeReachable(t),
      writeJournal: (entry) => entries.push(entry),
    });
    await handle.done;
    const snapshot = entries.find((e) => e.kind === "fleet-snapshot");
    expect(snapshot).toBeDefined();
    if (snapshot?.kind === "fleet-snapshot") {
      expect(snapshot.node).toBe("mac-mini");
      expect(snapshot.node_mem.free_mb).toBe(1031);
      expect(snapshot.workloads).toHaveLength(1);
      expect(snapshot.workloads[0]!.name).toBe("qwen-host");
      expect(snapshot.workloads[0]!.reachable).toBe(true);
    }
  });

  it("probes all workloads in parallel", async () => {
    const calls: string[] = [];
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [
        { name: "a", endpoint: "http://a", kind: "ModelHost" },
        { name: "b", endpoint: "http://b", kind: "ModelHost" },
        { name: "c", endpoint: "http://c", kind: "ModelHost" },
      ],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => {
        calls.push(t.name);
        return makeReachable(t);
      },
      writeJournal: (entry) => {
        void entry;
      },
    });
    await handle.done;
    expect(calls.sort()).toEqual(["a", "b", "c"]);
  });

  it("tick survives a probe rejection — affected workload marked unreachable", async () => {
    const entries: FleetJournalEntry[] = [];
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [
        { name: "good", endpoint: "http://good", kind: "ModelHost" },
        { name: "bad", endpoint: "http://bad", kind: "ModelHost" },
      ],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => {
        if (t.name === "bad") throw new Error("probe network failure");
        return makeReachable(t);
      },
      writeJournal: (entry) => entries.push(entry),
    });
    await handle.done;
    const snapshot = entries.find((e) => e.kind === "fleet-snapshot");
    if (snapshot?.kind === "fleet-snapshot") {
      const good = snapshot.workloads.find((w) => w.name === "good");
      const bad = snapshot.workloads.find((w) => w.name === "bad");
      expect(good?.reachable).toBe(true);
      expect(bad?.reachable).toBe(false);
      expect(bad?.consecutiveErrors).toBe(1);
    }
  });

  it("continues looping when a tick fails and records fleet-tick-error", async () => {
    const entries: FleetJournalEntry[] = [];
    let probeCalls = 0;
    let successfulTicks = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        probeCalls++;
        if (probeCalls === 2) throw new Error("simulated node probe failure");
        return FAKE_NODE_MEM;
      },
      probeWorkload: async (t) => makeReachable(t),
      onTick: () => {
        successfulTicks++;
        if (successfulTicks >= 3) handle.stop();
      },
      writeJournal: (entry) => entries.push(entry),
    });
    await handle.done;
    expect(successfulTicks).toBe(3);
    expect(probeCalls).toBe(4);
    const tickErrors = entries.filter(
      (e): e is FleetTickErrorEntry => e.kind === "fleet-tick-error",
    );
    expect(tickErrors).toHaveLength(1);
    expect(tickErrors[0]?.message).toBe("simulated node probe failure");
    expect(entries.filter((e) => e.kind === "fleet-snapshot")).toHaveLength(3);
  });

  it("emits fleet-transition + fleet-proposal on NORMAL→HIGH pressure flip", async () => {
    const entries: FleetJournalEntry[] = [];
    const HIGH_MEM: NodeMemSnapshot = {
      free_mb: 30,
      compressor_mb: 4000,
      active_mb: 0,
      inactive_mb: 0,
      wired_mb: 0,
      swap_in: 0,
      swap_out: 0,
    };
    let tickIdx = 0;
    const handle = startSupervisorLoop({
      node: "local",
      once: false,
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (tickIdx++ >= 3) handle.stop();
        return HIGH_MEM;
      },
      probeWorkload: async (t) => ({ ...makeReachable(t), rss_mb: 12000 }),
      writeJournal: (entry) => entries.push(entry),
      pressureThresholds: {
        headroomMinMb: 512,
        compressorWarnMb: 2048,
        consecutiveTicks: 3,
        clearTicks: 5,
      },
    });
    await handle.done;
    const transitions = entries.filter(isTransition);
    const proposals = entries.filter((e) => e.kind === "fleet-proposal");
    expect(transitions.length).toBe(1);
    expect(proposals.length).toBe(1);
    expect(transitions[0]!.from).toBe("NORMAL");
    expect(transitions[0]!.to).toBe("HIGH");
    if (proposals[0]!.action.type === "evict") {
      expect(proposals[0]!.action.workload).toBe("qwen-host");
    }
  });

  it("applies pressure hysteresis before clearing HIGH and reopening", async () => {
    const entries: FleetJournalEntry[] = [];
    const HIGH_MEM: NodeMemSnapshot = {
      free_mb: 30,
      compressor_mb: 4000,
      active_mb: 0,
      inactive_mb: 0,
      wired_mb: 0,
      swap_in: 0,
      swap_out: 0,
    };
    const NORMAL_MEM: NodeMemSnapshot = {
      free_mb: 4096,
      compressor_mb: 100,
      active_mb: 0,
      inactive_mb: 0,
      wired_mb: 0,
      swap_in: 0,
      swap_out: 0,
    };
    const sequence: NodeMemSnapshot[] = [
      HIGH_MEM,
      HIGH_MEM,
      HIGH_MEM,
      NORMAL_MEM,
      HIGH_MEM,
      HIGH_MEM,
      HIGH_MEM,
      NORMAL_MEM,
      NORMAL_MEM,
      NORMAL_MEM,
      HIGH_MEM,
      HIGH_MEM,
      HIGH_MEM,
    ];
    let tickIdx = 0;
    const handle = startSupervisorLoop({
      node: "local",
      once: false,
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        const next = sequence[tickIdx] ?? NORMAL_MEM;
        tickIdx++;
        if (tickIdx >= sequence.length) handle.stop();
        return next;
      },
      probeWorkload: async (t) => ({ ...makeReachable(t), rss_mb: 12000 }),
      writeJournal: (entry) => entries.push(entry),
      pressureThresholds: {
        headroomMinMb: 512,
        compressorWarnMb: 2048,
        consecutiveTicks: 3,
        clearTicks: 3,
      },
    });
    await handle.done;

    const pressureTransitions = entries
      .filter(isTransition)
      .filter((entry) => entry.signal === "pressure");
    const proposals = entries.filter((entry) => entry.kind === "fleet-proposal");

    expect(proposals.length).toBe(2);
    expect(pressureTransitions.length).toBe(2);

    expect(pressureTransitions[0]!.from).toBe("NORMAL");
    expect(pressureTransitions[0]!.to).toBe("HIGH");
    expect(pressureTransitions[1]!.from).toBe("NORMAL");
    expect(pressureTransitions[1]!.to).toBe("HIGH");

    const clearTransitions = entries
      .filter(isTransition)
      .filter((entry) => entry.signal === "pressure-cleared");
    expect(clearTransitions.length).toBe(1);
    expect(clearTransitions[0]!.from).toBe("HIGH");
    expect(clearTransitions[0]!.to).toBe("NORMAL");

    expect(proposals[0]!.kind).toBe("fleet-proposal");
    expect(proposals[1]!.kind).toBe("fleet-proposal");
  });

  it("applies oscillation hysteresis requiring clearTicks consecutive non-hot ticks", async () => {
    const entries: FleetJournalEntry[] = [];
    const HIGH_MEM: NodeMemSnapshot = {
      free_mb: 30,
      compressor_mb: 4000,
      active_mb: 0,
      inactive_mb: 0,
      wired_mb: 0,
      swap_in: 0,
      swap_out: 0,
    };
    const NORMAL_MEM: NodeMemSnapshot = {
      free_mb: 4096,
      compressor_mb: 100,
      active_mb: 0,
      inactive_mb: 0,
      wired_mb: 0,
      swap_in: 0,
      swap_out: 0,
    };
    const sequence = [
      HIGH_MEM,
      HIGH_MEM,
      HIGH_MEM,
      HIGH_MEM,
      NORMAL_MEM,
      HIGH_MEM,
      NORMAL_MEM,
      HIGH_MEM,
      NORMAL_MEM,
      NORMAL_MEM,
      NORMAL_MEM,
      NORMAL_MEM,
      NORMAL_MEM,
    ];
    const transitionsByTick: { tick: number; transition: string }[] = [];
    let tickIdx = 0;
    const handle = startSupervisorLoop({
      node: "local",
      once: false,
      intervalMs: 1,
      workloads: [TARGET],
      pressureThresholds: {
        headroomMinMb: 512,
        compressorWarnMb: 2048,
        consecutiveTicks: 3,
        clearTicks: 5,
      },
      probeNodeMem: async () => {
        const next = sequence[tickIdx] ?? NORMAL_MEM;
        tickIdx++;
        if (tickIdx >= sequence.length) handle.stop();
        return next;
      },
      probeWorkload: async (t) => ({ ...makeReachable(t), rss_mb: 12000 }),
      writeJournal: (entry) => {
        entries.push(entry);
        if (isTransition(entry)) {
          transitionsByTick.push({
            tick: tickIdx,
            transition: `${entry.signal}:${entry.from}->${entry.to}`,
          });
        }
      },
    });
    await handle.done;

    const pressureTransitions = entries
      .filter(isTransition)
      .filter((entry) => entry.signal === "pressure");
    const pressureClearTransitions = entries
      .filter(isTransition)
      .filter((entry) => entry.signal === "pressure-cleared");
    const pressurePressureTransitions = transitionsByTick.filter(({ transition }) =>
      transition.startsWith("pressure:"),
    );
    const pressureClearTicks = transitionsByTick
      .filter(({ transition }) => transition.startsWith("pressure-cleared:"))
      .map(({ tick }) => tick);

    expect(pressureTransitions.length).toBe(1);
    expect(pressurePressureTransitions.map(({ tick }) => tick)[0]).toBe(3);
    expect(pressureClearTransitions.length).toBe(1);
    expect(pressureClearTicks).toEqual([13]);
    expect(entries.filter((entry) => entry.kind === "fleet-proposal").length).toBe(1);
  });

  it("emits fleet-transition on NORMAL→HIGH even when all workloads are unreachable", async () => {
    const entries: FleetJournalEntry[] = [];
    const HIGH_MEM: NodeMemSnapshot = {
      free_mb: 30,
      compressor_mb: 4000,
      active_mb: 0,
      inactive_mb: 0,
      wired_mb: 0,
      swap_in: 0,
      swap_out: 0,
    };
    let tickIdx = 0;
    const handle = startSupervisorLoop({
      node: "local",
      once: false,
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (tickIdx++ >= 3) handle.stop();
        return HIGH_MEM;
      },
      probeWorkload: async () => {
        throw new Error("workload unreachable");
      },
      writeJournal: (entry) => entries.push(entry),
      pressureThresholds: {
        headroomMinMb: 512,
        compressorWarnMb: 2048,
        consecutiveTicks: 3,
        clearTicks: 5,
      },
    });
    await handle.done;
    const transitions = entries.filter(isTransition).filter((e) => e.subjectKind === "node");
    const proposals = entries.filter((e) => e.kind === "fleet-proposal");
    expect(transitions.length).toBe(1);
    expect(transitions[0]!.from).toBe("NORMAL");
    expect(transitions[0]!.to).toBe("HIGH");
    expect(proposals.length).toBe(0);
  });

  it("emits fleet-transition + fleet-proposal on healthy→degraded workload flip", async () => {
    const entries: FleetJournalEntry[] = [];
    let calls = 0;
    const handle = startSupervisorLoop({
      node: "mac-mini",
      once: true,
      workloads: [TARGET],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => ({
        ...makeReachable(t),
        reachable: false,
        consecutiveErrors: 4,
      }),
      writeJournal: (entry) => entries.push(entry),
      onTick: () => {
        calls++;
      },
    });
    await handle.done;
    expect(calls).toBe(1);
    const transitions = entries.filter((e) => e.kind === "fleet-transition");
    const proposals = entries.filter((e) => e.kind === "fleet-proposal");
    expect(transitions.length).toBe(1);
    expect(proposals.length).toBe(1);
    expect(transitions[0]!.signal).toBe("degraded");
    expect(transitions[0]!.from).toBe("healthy");
    expect(transitions[0]!.to).toBe("degraded");
    expect(transitions[0]!.subject).toBe("qwen-host");
    if (proposals[0]!.action.type === "restart") {
      expect(proposals[0]!.action.workload).toBe("qwen-host");
    }
  });

  it("onTick callback receives the snapshot", async () => {
    const observed: { kind: string; node: string }[] = [];
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [TARGET],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => makeReachable(t),
      writeJournal: (entry) => {
        void entry;
      },
      onTick: (snapshot) => {
        observed.push({ kind: snapshot.kind, node: snapshot.node });
      },
    });
    await handle.done;
    expect(observed).toEqual([{ kind: "fleet-snapshot", node: "local" }]);
  });

  it("emits a fleet-pressure-status entry on the same tick as the NORMAL->HIGH transition", async () => {
    const entries: FleetJournalEntry[] = [];
    let tickCount = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (tickCount++ >= 3) handle.stop();
        return { ...FAKE_NODE_MEM, free_mb: 100, compressor_mb: 4000 };
      },
      probeWorkload: async (t) => makeReachable(t),
      writeJournal: (entry) => entries.push(entry),
      pressureThresholds: {
        headroomMinMb: 512,
        compressorWarnMb: 2048,
        consecutiveTicks: 3,
        clearTicks: 5,
      },
      pressureStatusEveryTicks: 0, // disable periodic to ensure we only get the inline one
    });
    await handle.done;

    const transitions = entries.filter(
      (e): e is FleetTransitionEntry => e.kind === "fleet-transition" && e.to === "HIGH",
    );
    const statuses = entries.filter(
      (e): e is FleetPressureStatusEntry => e.kind === "fleet-pressure-status",
    );
    expect(transitions.length).toBe(1);
    expect(statuses.length).toBe(1);
    const status = statuses[0];
    const transition = transitions[0];
    expect(status).toBeDefined();
    expect(transition).toBeDefined();
    if (!status || !transition) throw new Error("expected transition and status");
    expect(status.ts).toBe(transition.ts);
    expect(status.enteredAt).toBe(transition.ts);
    expect(status.durationMs).toBe(0);
  });

  it("PR-3: publishes the migration controller's in-flight moves in the snapshot", async () => {
    // A real controller with a move deployed-but-not-yet-removed: executeMove
    // registers a pending health poll, so getInFlightMoves() is non-empty going
    // into the next tick. The loop must carry that intent in the snapshot
    // (design §2/§4) so a successor honors it.
    const nowMs = 1_700_000_000_000;
    const controller = new MigrationController({
      peers: ["m2mini"],
      fetchSnapshot: async (node): Promise<NodeSnapshot> => ({
        node,
        pressureState: "NORMAL",
        nodeMem: { freeMb: 16_000 },
        workloads: [], // dest not yet reachable -> move stays pending
      }),
      deployWorkload: async (): Promise<void> => undefined,
      removeWorkload: async (): Promise<void> => undefined,
      selfNode: "local",
      getLeaseHolder: (): string | null => "local",
      getNowMs: (): number => nowMs,
      healthTimeoutMs: 1_000_000,
    });

    const proposal: MoveProposal = {
      workload: "model-a",
      fromNode: "local",
      toNode: "m2mini",
      proposalId: "move-1",
      evictProposalId: "evict-1",
      expiresAt: new Date(nowMs + 30_000).toISOString(),
      expiresAtMs: nowMs + 30_000,
    };
    await controller.executeMove(proposal, () => undefined);
    expect(controller.getInFlightMoves()).toHaveLength(1);

    const snapshots: FleetSnapshotEntry[] = [];
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [TARGET],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => makeReachable(t),
      migrationController: controller,
      writeJournal: (entry) => {
        if (entry.kind === "fleet-snapshot") snapshots.push(entry);
      },
    });
    await handle.done;

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.inFlightMoves).toEqual([
      {
        workload: "model-a",
        fromNode: "local",
        toNode: "m2mini",
        proposalId: "move-1",
        deployedAtMs: nowMs,
      },
    ]);
  });

  it("PR-3: omits inFlightMoves from the snapshot when there are none (back-compat)", async () => {
    const snapshots: FleetSnapshotEntry[] = [];
    const handle = startSupervisorLoop({
      node: "local",
      once: true,
      workloads: [TARGET],
      probeNodeMem: async () => FAKE_NODE_MEM,
      probeWorkload: async (t) => makeReachable(t),
      writeJournal: (entry) => {
        if (entry.kind === "fleet-snapshot") snapshots.push(entry);
      },
    });
    await handle.done;

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.inFlightMoves).toBeUndefined();
  });
});

function makeReachable(target: WorkloadTarget): WorkloadSnapshot {
  return {
    name: target.name,
    kind: target.kind,
    endpoint: target.endpoint,
    priority: target.priority ?? 50,
    rss_mb: null,
    request_rate_5m: null,
    error_rate_5m: 0,
    p50_ms: 12,
    p95_ms: 12,
    models: ["Qwen3.6-35B-A3B-4bit"],
    reachable: true,
    consecutiveErrors: 0,
  };
}

describe("startSupervisorLoop source staleness", () => {
  it("journals every stale boundary and reloads once debounced, after the tick", async () => {
    const entries: FleetJournalEntry[] = [];
    let reloadCalls = 0;
    let staleCalls = 0;
    let ticks = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (++ticks >= 2) handle.stop();
        return FAKE_NODE_MEM;
      },
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (e) => entries.push(e),
      startupRev: "aaa",
      checkSourceStale: () => ({ currentRev: "bbb", shouldReload: ++staleCalls >= 2 }),
      onSourceReload: () => {
        reloadCalls++;
      },
    });
    await handle.done;

    const stale = entries.filter(
      (e): e is FleetSourceStaleEntry => e.kind === "fleet-source-stale",
    );
    // two boundaries differ in `reloading` (false then true), so both emit on
    // transition — log-on-transition collapses only identical consecutive sigs
    expect(stale.length).toBe(2);
    expect(stale.every((e) => e.startupRev === "aaa" && e.currentRev === "bbb")).toBe(true);
    expect(stale[0]?.reloading).toBe(false); // below the debounce on the first boundary
    expect(stale[1]?.reloading).toBe(true);
    expect(reloadCalls).toBe(1); // reload only once the debounce is satisfied
    // the reload boundary fired strictly AFTER the tick journaled its snapshot
    const kinds = entries.map((e) => e.kind);
    expect(kinds.lastIndexOf("fleet-source-stale")).toBeGreaterThan(
      kinds.lastIndexOf("fleet-snapshot"),
    );
  });

  it("warns but does not reload when reloadOnSourceChange is false", async () => {
    const entries: FleetJournalEntry[] = [];
    let reloadCalls = 0;
    let ticks = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (++ticks >= 2) handle.stop();
        return FAKE_NODE_MEM;
      },
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (e) => entries.push(e),
      startupRev: "aaa",
      checkSourceStale: () => ({ currentRev: "bbb", shouldReload: true }),
      onSourceReload: () => {
        reloadCalls++;
      },
      reloadOnSourceChange: false,
    });
    await handle.done;

    const stale = entries.filter(
      (e): e is FleetSourceStaleEntry => e.kind === "fleet-source-stale",
    );
    // the warning fires once per (rev,reloading) transition, not every boundary —
    // both ticks share the same (bbb, reloading=false) sig, so they collapse to one
    expect(stale.length).toBe(1);
    expect(stale.every((e) => !e.reloading)).toBe(true);
    expect(reloadCalls).toBe(0); // but no reload
  });

  it("does not warn or reload when the source is unchanged", async () => {
    const entries: FleetJournalEntry[] = [];
    let reloadCalls = 0;
    let ticks = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (++ticks >= 2) handle.stop();
        return FAKE_NODE_MEM;
      },
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (e) => entries.push(e),
      startupRev: "aaa",
      checkSourceStale: () => ({ currentRev: "aaa", shouldReload: false }),
      onSourceReload: () => {
        reloadCalls++;
      },
    });
    await handle.done;
    expect(entries.some((e) => e.kind === "fleet-source-stale")).toBe(false);
    expect(reloadCalls).toBe(0);
  });

  it("never reloads on a null current revision (read failure)", async () => {
    const entries: FleetJournalEntry[] = [];
    let reloadCalls = 0;
    let ticks = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (++ticks >= 2) handle.stop();
        return FAKE_NODE_MEM;
      },
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (e) => entries.push(e),
      startupRev: "aaa",
      checkSourceStale: () => ({ currentRev: null, shouldReload: false }),
      onSourceReload: () => {
        reloadCalls++;
      },
    });
    await handle.done;
    expect(entries.some((e) => e.kind === "fleet-source-stale")).toBe(false);
    expect(reloadCalls).toBe(0);
  });

  it("is inert when startupRev is not set (feature off)", async () => {
    const entries: FleetJournalEntry[] = [];
    let staleCalls = 0;
    let ticks = 0;
    const handle = startSupervisorLoop({
      node: "local",
      intervalMs: 1,
      workloads: [TARGET],
      probeNodeMem: async () => {
        if (++ticks >= 2) handle.stop();
        return FAKE_NODE_MEM;
      },
      probeWorkload: async (t) => makeReachableLocal(t),
      writeJournal: (e) => entries.push(e),
      // startupRev intentionally omitted; the check fn must never be consulted
      checkSourceStale: () => {
        staleCalls++;
        return { currentRev: "bbb", shouldReload: true };
      },
    });
    await handle.done;
    expect(staleCalls).toBe(0);
    expect(entries.some((e) => e.kind === "fleet-source-stale")).toBe(false);
  });
});
