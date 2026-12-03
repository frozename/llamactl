// Part of #284: pin the dry-run forced-unload preview. The preview must
// report the same refusals as the real operator path and, for an open
// workload, exactly what would be revoked or released — without mutating the
// lease registry, the session registry, or touching the engine stop path.
import {
  createResidencyLeases,
  type Lease,
  type ResidencyLeases,
  setResidencyLeaseRegistry,
} from "@llamactl/core/residency/leases";
import {
  createSessionRefcounts,
  type SessionRefcounts,
  setSessionRefcountRegistry,
} from "@llamactl/core/residency/sessions";
import { afterEach, describe, expect, mock, test } from "bun:test";

const MOD = "../../src/residency/force-unload.js";

type PreviewResult = {
  ok: boolean;
  dryRun?: boolean;
  reason?: string;
  workload?: string;
  detail?: string;
  kind?: string;
  currentEpoch?: number;
  wouldRevoke?: string[];
  wouldReleaseSessions?: string[];
  source?: string;
};

type RealResult = {
  ok: boolean;
  reason?: string;
  workload?: string;
  detail?: string;
  revoked?: string[];
  releasedSessions?: string[];
  epoch?: number;
};

type PreviewModule = {
  previewForceUnload: (o: {
    workload: string;
    reason: string;
    kind: "modelrun" | "modelhost" | null;
    registry: ResidencyLeases | null;
    sessions?: SessionRefcounts | null;
  }) => PreviewResult;
  forceUnloadWorkload: (o: {
    workload: string;
    reason: string;
    kind: "modelrun" | "modelhost" | null;
    registry: ResidencyLeases | null;
    stop: () => Promise<{ stopped: boolean; detail?: string }>;
    sessions?: SessionRefcounts | null;
  }) => Promise<RealResult>;
};

async function load(): Promise<PreviewModule> {
  const mod = (await import(MOD).catch(() => ({}))) as Record<string, unknown>;
  expect(typeof mod["previewForceUnload"]).toBe("function");
  expect(typeof mod["forceUnloadWorkload"]).toBe("function");
  return mod as unknown as PreviewModule;
}

function acquireLease(reg: ResidencyLeases, workload: string): Lease {
  const got = reg.acquire(workload);
  if (!got.ok) {
    throw new Error(`acquire(${workload}) refused: ${got.reason}`);
  }
  return got.lease;
}

function newSessions(): SessionRefcounts {
  return createSessionRefcounts({ idleTimeoutMs: 1000, now: () => 0 });
}

function okStop(): Promise<{ stopped: boolean }> {
  return Promise.resolve({ stopped: true });
}

function mustNotMutate(): never {
  throw new Error("preview must not mutate");
}

afterEach(() => {
  setSessionRefcountRegistry(null);
  setResidencyLeaseRegistry(null);
});

describe("previewForceUnload", () => {
  test("null registry mirrors the real Unavailable refusal without touching stop", async () => {
    const m = await load();
    const stop = mock(() => Promise.resolve({ stopped: true }));
    const real = await m.forceUnloadWorkload({
      workload: "w",
      reason: "r",
      kind: "modelrun",
      registry: null,
      stop,
      sessions: null,
    });

    const preview = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: "modelrun",
      registry: null,
      sessions: null,
    });

    expect(preview).toEqual({ ...real, dryRun: true });
    expect(preview).toEqual({
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      workload: "w",
      detail: "no residency lease registry installed; nothing to fence",
    });
    expect(stop).toHaveBeenCalledTimes(0);
  });

  test("null registry and null kind reports Unavailable before UnknownWorkload", async () => {
    const m = await load();
    const stop = mock(() => Promise.resolve({ stopped: true }));
    const real = await m.forceUnloadWorkload({
      workload: "w",
      reason: "r",
      kind: null,
      registry: null,
      stop,
      sessions: null,
    });

    const preview = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: null,
      registry: null,
      sessions: null,
    });

    expect(real).toEqual({
      ok: false,
      reason: "Unavailable",
      workload: "w",
      detail: "no residency lease registry installed; nothing to fence",
    });
    expect(preview).toEqual({ ...real, dryRun: true });
    expect(stop).toHaveBeenCalledTimes(0);
  });

  test("null kind mirrors the real UnknownWorkload refusal", async () => {
    const m = await load();
    const registry = createResidencyLeases();
    const sessions = newSessions();
    const real = await m.forceUnloadWorkload({
      workload: "w",
      reason: "r",
      kind: null,
      registry,
      stop: okStop,
      sessions,
    });

    const preview = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: null,
      registry,
      sessions,
    });

    expect(preview).toEqual({ ...real, dryRun: true });
    expect(preview).toEqual({
      ok: false,
      dryRun: true,
      reason: "UnknownWorkload",
      workload: "w",
      detail: "no ModelRun or ModelHost named w",
    });
  });

  test("draining workload refuses DrainInProgress and leaves the snapshot unchanged", async () => {
    const m = await load();
    const registry = createResidencyLeases();
    const sessions = newSessions();
    const drain = registry.beginDrain("w");
    if (!drain.ok) {
      throw new Error(`beginDrain(w) refused: ${drain.reason}`);
    }
    const s0 = registry.snapshot("w");

    const preview = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: "modelrun",
      registry,
      sessions,
    });

    expect(preview).toEqual({
      ok: false,
      dryRun: true,
      reason: "DrainInProgress",
      workload: "w",
      detail: "a drain is already in progress; retry after it settles",
    });
    expect(registry.snapshot("w")).toEqual(s0);
  });

  test("unloaded workload refuses AlreadyUnloaded and leaves the snapshot unchanged", async () => {
    const m = await load();
    const registry = createResidencyLeases();
    const sessions = newSessions();
    const drain = registry.beginDrain("w");
    if (!drain.ok) {
      throw new Error(`beginDrain(w) refused: ${drain.reason}`);
    }
    expect(registry.commitUnload(drain.token, { force: true, reason: "x" })).toEqual({
      ok: true,
      revoked: [],
    });
    const s0 = registry.snapshot("w");

    const preview = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: "modelrun",
      registry,
      sessions,
    });

    expect(preview).toEqual({
      ok: false,
      dryRun: true,
      reason: "AlreadyUnloaded",
      workload: "w",
      detail: "workload is already unloaded at this epoch",
    });
    expect(registry.snapshot("w")).toEqual(s0);
  });

  test("open workload predicts revocations and session releases, then matches the real unload", async () => {
    const m = await load();
    const registry = createResidencyLeases();
    const sessions = newSessions();
    const lease1 = acquireLease(registry, "w");
    const lease2 = acquireLease(registry, "w");
    sessions.acquire("s1", "w");
    sessions.acquire("s2", "other");
    const s0 = registry.snapshot("w");

    const preview = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: "modelhost",
      registry,
      sessions,
    });

    expect(preview).toEqual({
      ok: true,
      dryRun: true,
      workload: "w",
      kind: "modelhost",
      currentEpoch: s0.epoch,
      wouldRevoke: [lease1.id, lease2.id],
      wouldReleaseSessions: ["s1"],
      source: "operator",
      reason: "r",
    });
    expect(registry.snapshot("w")).toEqual(s0);
    expect(sessions.activeSessions("w")).toEqual(["s1"]);
    const fresh = registry.acquire("w");
    expect(fresh.ok).toBe(true);
    if (fresh.ok) {
      expect(fresh.lease.release()).toBe(true);
    }

    const real = await m.forceUnloadWorkload({
      workload: "w",
      reason: "r",
      kind: "modelhost",
      registry,
      stop: okStop,
      sessions,
    });

    expect(real.revoked).toEqual(preview.wouldRevoke);
    expect(real.releasedSessions).toEqual(preview.wouldReleaseSessions);
    expect(real.epoch).toBe((preview.currentEpoch ?? -1) + 1);
  });

  test("explicit null sessions predicts none while omitted sessions use the installed registry", async () => {
    const m = await load();
    const registry = createResidencyLeases();

    const withoutSessions = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: "modelrun",
      registry,
      sessions: null,
    });

    expect(withoutSessions).toEqual({
      ok: true,
      dryRun: true,
      workload: "w",
      kind: "modelrun",
      currentEpoch: 0,
      wouldRevoke: [],
      wouldReleaseSessions: [],
      source: "operator",
      reason: "r",
    });

    const installedSessions = newSessions();
    installedSessions.acquire("s9", "w");
    setSessionRefcountRegistry(installedSessions);

    const withDefaultSessions = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: "modelrun",
      registry,
    });

    expect(withDefaultSessions).toEqual({
      ok: true,
      dryRun: true,
      workload: "w",
      kind: "modelrun",
      currentEpoch: 0,
      wouldRevoke: [],
      wouldReleaseSessions: ["s9"],
      source: "operator",
      reason: "r",
    });
    expect(installedSessions.activeSessions("w")).toEqual(["s9"]);
  });

  test("throwing activeSessions refuses Unavailable before any release or lease mutation", async () => {
    const m = await load();
    const registry = createResidencyLeases();
    acquireLease(registry, "w");
    const s0 = registry.snapshot("w");
    const realSessions = newSessions();
    const forceRelease = mock((_workload: string): string[] => []);
    const sessions: SessionRefcounts = {
      ...realSessions,
      activeSessions: (_workload: string): string[] => {
        throw new Error("boom");
      },
      forceRelease,
    };

    const preview = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: "modelrun",
      registry,
      sessions,
    });

    expect(preview).toEqual({
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      workload: "w",
      detail:
        "session registry could not list sessions for w (boom); nothing would be unloaded or stopped",
    });
    expect(forceRelease).toHaveBeenCalledTimes(0);
    expect(registry.snapshot("w")).toEqual(s0);
    expect(registry.snapshot("w").phase).toBe("open");
  });

  test("preview uses only read methods even when every mutating method is rigged to throw", async () => {
    const m = await load();
    const realRegistry = createResidencyLeases();
    const lease1 = acquireLease(realRegistry, "w");
    const lease2 = acquireLease(realRegistry, "w");
    const registry: ResidencyLeases = {
      ...realRegistry,
      acquire: (): never => mustNotMutate(),
      beginDrain: (): never => mustNotMutate(),
      commitUnload: (): never => mustNotMutate(),
      cancelDrain: (): never => mustNotMutate(),
      reopen: (): never => mustNotMutate(),
    };
    const realSessions = newSessions();
    realSessions.acquire("s1", "w");
    const sessions: SessionRefcounts = {
      ...realSessions,
      acquire: (): never => mustNotMutate(),
      forceRelease: (): never => mustNotMutate(),
      releaseSession: (): never => mustNotMutate(),
    };

    const preview = m.previewForceUnload({
      workload: "w",
      reason: "r",
      kind: "modelrun",
      registry,
      sessions,
    });

    expect(preview).toEqual({
      ok: true,
      dryRun: true,
      workload: "w",
      kind: "modelrun",
      currentEpoch: 0,
      wouldRevoke: [lease1.id, lease2.id],
      wouldReleaseSessions: ["s1"],
      source: "operator",
      reason: "r",
    });
  });
});
