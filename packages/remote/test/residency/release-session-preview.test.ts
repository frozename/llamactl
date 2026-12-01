// #284 (DF-11) RED: previewReleaseResidencySession is the read-only
// per-session twin of releaseResidencySession, exposed as the
// residencyReleaseSessionPreview query. The helper is reached through a
// guarded dynamic import and the procedure through the untyped router lookup,
// so the missing seams fail by assertion rather than by module or type error.
import {
  createSessionRefcounts,
  type SessionRefcounts,
  type SessionSnapshot,
  setSessionRefcountRegistry,
} from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../../src/router.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";

const MOD = "../../src/residency/force-unload.js";

type ReleaseSessionPreviewResult = {
  ok: boolean;
  dryRun?: true;
  sessionId?: string;
  workload?: string;
  refs?: number;
  forced?: boolean;
  source?: string;
  reason?: string;
  detail?: string;
};

type PreviewReleaseResidencySessionModule = {
  previewReleaseResidencySession: (opts: {
    sessionId: string;
    force?: boolean;
    sessions?: SessionRefcounts | null;
  }) => ReleaseSessionPreviewResult;
};

type PreviewCaller = {
  residencyReleaseSessionPreview: (input: {
    sessionId: string;
    force?: boolean;
  }) => Promise<ReleaseSessionPreviewResult>;
};

const originalEnv = { ...process.env };
let tmp = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-release-session-preview-"));
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: tmp,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "residency-state", "operations.sqlite"),
  });
  setSessionRefcountRegistry(null);
});

afterEach(() => {
  setSessionRefcountRegistry(null);
  rmSync(tmp, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
});

async function loadPreview(): Promise<PreviewReleaseResidencySessionModule> {
  const mod = (await import(MOD).catch(() => ({}))) as Record<string, unknown>;
  expect(typeof mod["previewReleaseResidencySession"]).toBe("function");
  return mod as unknown as PreviewReleaseResidencySessionModule;
}

function previewCaller(): PreviewCaller {
  const procs = (router as unknown as { _def: { procedures: Record<string, unknown> } })._def
    .procedures;
  expect(Object.keys(procs)).toContain("residencyReleaseSessionPreview");
  const procedure = procs["residencyReleaseSessionPreview"] as { _def?: { type?: unknown } };
  expect(procedure._def?.type).toBe("query");
  const caller = router.createCaller({}) as unknown as Record<string, unknown>;
  expect(typeof caller["residencyReleaseSessionPreview"]).toBe("function");
  return caller as unknown as PreviewCaller;
}

async function settledRejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return null;
  } catch (e) {
    return e;
  }
}

function installSessions(): SessionRefcounts {
  const sessions = createSessionRefcounts({ idleTimeoutMs: 1000, now: () => 0 });
  setSessionRefcountRegistry(sessions);
  return sessions;
}

function bindIdle(reg: SessionRefcounts, sessionId: string, workload: string): void {
  const got = reg.acquire(sessionId, workload);
  if (!got.ok) {
    throw new Error(`acquire(${sessionId}) refused: ${got.reason}`);
  }
  reg.release(sessionId, got.generation);
}

type MutatingCall = "acquire" | "forceRelease" | "release" | "releaseSession";
type RecordedCalls = Record<MutatingCall, unknown[][]>;

function recordingCalls(): RecordedCalls {
  return { acquire: [], forceRelease: [], release: [], releaseSession: [] };
}

function baseRecordingStub(calls: RecordedCalls): SessionRefcounts {
  return {
    acquire: (sessionId, workload): ReturnType<SessionRefcounts["acquire"]> => {
      calls.acquire.push([sessionId, workload]);
      return { ok: false, reason: "AffinityConflict", boundWorkload: workload };
    },
    release: (sessionId, generation): void => {
      calls.release.push([sessionId, generation]);
    },
    touch: () => undefined,
    forceRelease: (workload): ReturnType<SessionRefcounts["forceRelease"]> => {
      calls.forceRelease.push([workload]);
      return [];
    },
    activeSessions: () => [],
    checkUnload: () => ({ ok: true, released: [] }),
  };
}

function addRecordingReleaseSession(stub: SessionRefcounts, calls: RecordedCalls): void {
  stub.releaseSession = (
    sessionId,
    opts,
  ): ReturnType<NonNullable<SessionRefcounts["releaseSession"]>> => {
    calls.releaseSession.push([sessionId, opts]);
    return { ok: false, reason: "SessionNotFound", sessionId };
  };
}

function stubWithoutRelease(calls: RecordedCalls): SessionRefcounts {
  return baseRecordingStub(calls);
}

function stubWithReleaseNoSnapshot(calls: RecordedCalls): SessionRefcounts {
  const stub = baseRecordingStub(calls);
  addRecordingReleaseSession(stub, calls);
  return stub;
}

function stubWithThrowingSnapshot(calls: RecordedCalls): SessionRefcounts {
  const stub = stubWithReleaseNoSnapshot(calls);
  stub.snapshot = (): SessionSnapshot => {
    throw new Error("boom");
  };
  return stub;
}

function expectNoMutatingCalls(calls: RecordedCalls): void {
  expect(calls).toEqual({ acquire: [], forceRelease: [], release: [], releaseSession: [] });
}

describe("previewReleaseResidencySession", () => {
  test("P1: an idle binding previews ok and remains bound", async () => {
    const { previewReleaseResidencySession } = await loadPreview();
    const sessions = installSessions();
    bindIdle(sessions, "s1", "w1");

    const result = previewReleaseResidencySession({ sessionId: "s1" });

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      sessionId: "s1",
      workload: "w1",
      refs: 0,
      forced: false,
      source: "operator",
    });
    expect(sessions.snapshot?.().sessions).toHaveLength(1);
    expect(sessions.snapshot?.().sessions[0]).toMatchObject({
      sessionId: "s1",
      workload: "w1",
      refs: 0,
    });
  });

  test("P2: an in-flight binding without force previews SessionInFlight", async () => {
    const { previewReleaseResidencySession } = await loadPreview();
    const sessions = installSessions();
    sessions.acquire("s1", "w1");

    const result = previewReleaseResidencySession({ sessionId: "s1" });

    expect(result).toEqual({
      ok: false,
      dryRun: true,
      reason: "SessionInFlight",
      sessionId: "s1",
      workload: "w1",
      refs: 1,
      detail: "session s1 has 1 in-flight request(s) on w1; retry once they settle or pass force",
    });
  });

  test("P3: an in-flight binding with force previews a forced release without releasing", async () => {
    const { previewReleaseResidencySession } = await loadPreview();
    const sessions = installSessions();
    sessions.acquire("s1", "w1");

    const result = previewReleaseResidencySession({ sessionId: "s1", force: true });

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      sessionId: "s1",
      workload: "w1",
      refs: 1,
      forced: true,
      source: "operator",
    });
    expect(sessions.snapshot?.().sessions[0]).toMatchObject({
      sessionId: "s1",
      workload: "w1",
      refs: 1,
    });
  });

  test("P4: an unknown id previews SessionNotFound", async () => {
    const { previewReleaseResidencySession } = await loadPreview();
    installSessions();

    const result = previewReleaseResidencySession({ sessionId: "zz" });

    expect(result).toEqual({
      ok: false,
      dryRun: true,
      reason: "SessionNotFound",
      sessionId: "zz",
      detail: "no live session zz (unknown or idled out)",
    });
  });

  test("P5: a null registry previews Unavailable", async () => {
    const { previewReleaseResidencySession } = await loadPreview();

    const result = previewReleaseResidencySession({ sessionId: "s1" });

    expect(result).toEqual({
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      sessionId: "s1",
      detail: "no session registry installed; nothing to release",
    });
  });

  test("P6: a registry without releaseSession previews Unavailable", async () => {
    const { previewReleaseResidencySession } = await loadPreview();
    const calls = recordingCalls();
    setSessionRefcountRegistry(stubWithoutRelease(calls));

    const result = previewReleaseResidencySession({ sessionId: "s1" });

    expect(result).toEqual({
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      sessionId: "s1",
      detail: "the installed session registry does not support per-session release",
    });
  });

  test("P7: a registry with releaseSession but no snapshot previews SessionsUnknown", async () => {
    const { previewReleaseResidencySession } = await loadPreview();
    const calls = recordingCalls();
    setSessionRefcountRegistry(stubWithReleaseNoSnapshot(calls));

    const result = previewReleaseResidencySession({ sessionId: "s1" });

    expect(result).toEqual({
      ok: false,
      dryRun: true,
      reason: "SessionsUnknown",
      sessionId: "s1",
      detail: "session registry could not preview s1 (no snapshot)",
    });
  });

  test("P8: a throwing snapshot previews SessionsUnknown with the release wording", async () => {
    const { previewReleaseResidencySession } = await loadPreview();
    const calls = recordingCalls();
    setSessionRefcountRegistry(stubWithThrowingSnapshot(calls));

    const result = previewReleaseResidencySession({ sessionId: "s1" });

    expect(result).toEqual({
      ok: false,
      dryRun: true,
      reason: "SessionsUnknown",
      sessionId: "s1",
      detail: "session registry could not release s1 (boom)",
    });
  });

  test("P9: the unsupported and throwing registry previews never call a mutating method", async () => {
    const { previewReleaseResidencySession } = await loadPreview();

    for (const makeStub of [
      stubWithoutRelease,
      stubWithReleaseNoSnapshot,
      stubWithThrowingSnapshot,
    ]) {
      const calls = recordingCalls();
      setSessionRefcountRegistry(makeStub(calls));

      previewReleaseResidencySession({ sessionId: "s1" });

      expectNoMutatingCalls(calls);
    }
  });

  test("P9b: a successful preview with and without force records zero mutating calls", async () => {
    const { previewReleaseResidencySession } = await loadPreview();
    const calls = recordingCalls();
    const stub = stubWithReleaseNoSnapshot(calls);
    stub.snapshot = (): SessionSnapshot => ({
      idleTimeoutMs: 1000,
      sessions: [{ sessionId: "s1", workload: "w1", refs: 0, idleMs: 0, expiresInMs: 1000 }],
    });
    setSessionRefcountRegistry(stub);

    const inputs: { sessionId: string; force?: boolean }[] = [
      { sessionId: "s1" },
      { sessionId: "s1", force: true },
    ];
    for (const input of inputs) {
      const result = previewReleaseResidencySession(input);
      expect(result).toMatchObject({
        ok: true,
        dryRun: true,
        sessionId: "s1",
        workload: "w1",
        refs: 0,
        forced: false,
        source: "operator",
      });
    }

    expectNoMutatingCalls(calls);
  });
});

describe("residencyReleaseSessionPreview procedure", () => {
  test("P10: the query previews without confirm and validates the session id", async () => {
    const sessions = installSessions();
    bindIdle(sessions, "s1", "w1");
    const caller = previewCaller();

    const result = await caller.residencyReleaseSessionPreview({ sessionId: "s1" });

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      sessionId: "s1",
      workload: "w1",
      refs: 0,
      forced: false,
      source: "operator",
    });
    expect(sessions.snapshot?.().sessions[0]).toMatchObject({ sessionId: "s1", refs: 0 });

    for (const sessionId of ["x".repeat(129), "a/b"]) {
      const rejection = await settledRejection(
        caller.residencyReleaseSessionPreview({ sessionId }),
      );
      expect(rejection).toMatchObject({ code: "BAD_REQUEST" });
    }
  });
});
