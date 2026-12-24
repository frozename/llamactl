import { expect, test } from "bun:test";

import {
  DEFAULT_SESSION_RUNTIME_CAPABILITIES,
  evaluateSessionPhaseTransition,
  isLegalSessionPhaseTransition,
  isSessionPhase,
  reusablePrefixTokens,
  selectPreemptionVictims,
  SESSION_PHASES,
  type SessionPreemptionCandidate,
  type SessionRuntimeCapabilities,
} from "../../src/residency/session-phases.js";

function candidate(
  overrides: Partial<SessionPreemptionCandidate> & { sessionId: string },
): SessionPreemptionCandidate {
  return {
    runtime: "gufo",
    phase: "WAITING_FOR_TOOL",
    idleMs: 0,
    retainedBytes: 0,
    ...overrides,
  };
}

test("phase vocabulary is the closed seven-state session lifecycle", () => {
  expect(SESSION_PHASES).toEqual([
    "QUEUED",
    "PREFILL",
    "DECODING",
    "WAITING_FOR_TOOL",
    "SUSPENDED",
    "RESTORING",
    "CLOSED",
  ]);
  expect(isSessionPhase("QUEUED")).toBe(true);
  expect(isSessionPhase("queued")).toBe(false);
  expect(isSessionPhase("RESTORED")).toBe(false);
});

test("every legal transition passes and every illegal transition is refused with a named reason", () => {
  const legal = new Set([
    "QUEUED>PREFILL",
    "QUEUED>CLOSED",
    "PREFILL>DECODING",
    "PREFILL>CLOSED",
    "DECODING>WAITING_FOR_TOOL",
    "DECODING>CLOSED",
    "WAITING_FOR_TOOL>PREFILL",
    "WAITING_FOR_TOOL>SUSPENDED",
    "WAITING_FOR_TOOL>CLOSED",
    "SUSPENDED>RESTORING",
    "SUSPENDED>CLOSED",
    "RESTORING>PREFILL",
    "RESTORING>CLOSED",
  ]);

  for (const from of SESSION_PHASES) {
    for (const to of SESSION_PHASES) {
      const key = `${from}>${to}`;
      const decision = evaluateSessionPhaseTransition(from, to);
      if (legal.has(key)) {
        expect(decision).toEqual({ ok: true });
        expect(isLegalSessionPhaseTransition(from, to)).toBe(true);
      } else {
        expect(decision).toEqual({
          ok: false,
          reason: "IllegalTransition",
          detail: `session phase transition ${from} -> ${to} is not legal`,
          from,
          to,
        });
        expect(isLegalSessionPhaseTransition(from, to)).toBe(false);
      }
    }
  }
});

test("reusable prefix is positive while waiting for a tool at the same effort", () => {
  expect(
    reusablePrefixTokens({ phase: "WAITING_FOR_TOOL", effort: "high", prefixTokens: 512 }, "high"),
  ).toBe(512);
});

test("reusable prefix is zero across an effort change", () => {
  expect(
    reusablePrefixTokens({ phase: "WAITING_FOR_TOOL", effort: "high", prefixTokens: 512 }, "low"),
  ).toBe(0);
  expect(
    reusablePrefixTokens(
      { phase: "PREFILL", effort: "high", prefixTokens: 512, restoreCompleted: true },
      "low",
    ),
  ).toBe(0);
});

test("reusable prefix is zero from suspended or incomplete restore states", () => {
  expect(
    reusablePrefixTokens({ phase: "SUSPENDED", effort: "high", prefixTokens: 512 }, "high"),
  ).toBe(0);
  expect(
    reusablePrefixTokens({ phase: "RESTORING", effort: "high", prefixTokens: 512 }, "high"),
  ).toBe(0);
  expect(
    reusablePrefixTokens(
      { phase: "PREFILL", effort: "high", prefixTokens: 512, restoreCompleted: false },
      "high",
    ),
  ).toBe(0);
});

test("reusable prefix is positive after restore has completed into prefill", () => {
  expect(
    reusablePrefixTokens(
      { phase: "PREFILL", effort: "high", prefixTokens: 512, restoreCompleted: true },
      "high",
    ),
  ).toBe(512);
});

test("a completed restore only grants prefix reuse in prefill", () => {
  for (const phase of ["QUEUED", "DECODING", "SUSPENDED", "RESTORING", "CLOSED"] as const) {
    expect({
      phase,
      tokens: reusablePrefixTokens(
        { phase, effort: "high", prefixTokens: 512, restoreCompleted: true },
        "high",
      ),
    }).toEqual({ phase, tokens: 0 });
  }
  expect(
    reusablePrefixTokens(
      { phase: "WAITING_FOR_TOOL", effort: "high", prefixTokens: 512, restoreCompleted: true },
      "high",
    ),
  ).toBe(512);
});

test("reusable prefix never returns non-positive or unknown token counts", () => {
  for (const prefixTokens of [0, -1, 1.5, Number.NaN]) {
    expect(
      reusablePrefixTokens({ phase: "WAITING_FOR_TOOL", effort: "high", prefixTokens }, "high"),
    ).toBe(0);
  }
  expect(reusablePrefixTokens({ phase: "WAITING_FOR_TOOL", effort: "high" }, "high")).toBe(0);
});

test("victim selection never picks decoding or prefill and orders waiting sessions longest idle first", () => {
  const capabilities: SessionRuntimeCapabilities = { gufo: { idleSpill: true } };
  const sessions = [
    candidate({ sessionId: "decoding", phase: "DECODING", idleMs: 1_000, retainedBytes: 1_000 }),
    candidate({ sessionId: "young", idleMs: 10, retainedBytes: 300 }),
    candidate({ sessionId: "oldest", idleMs: 100, retainedBytes: 500 }),
    candidate({ sessionId: "prefill", phase: "PREFILL", idleMs: 900, retainedBytes: 1_000 }),
    candidate({ sessionId: "middle", idleMs: 50, retainedBytes: 400 }),
  ];

  const result = selectPreemptionVictims(sessions, 700, capabilities);

  expect("insufficient" in result).toBe(false);
  if (!("insufficient" in result)) {
    expect(result.victims.map((victim) => victim.sessionId)).toEqual(["oldest", "middle"]);
    expect(result.freedBytes).toBe(900);
  }
});

test("victim selection breaks idle ties by code-unit session id order, not locale collation", () => {
  const capabilities: SessionRuntimeCapabilities = { gufo: { idleSpill: true } };
  const sessions = [
    candidate({ sessionId: "f", idleMs: 100, retainedBytes: 100 }),
    candidate({ sessionId: "a", idleMs: 100, retainedBytes: 100 }),
    candidate({ sessionId: "é", idleMs: 100, retainedBytes: 100 }),
    candidate({ sessionId: "B", idleMs: 100, retainedBytes: 100 }),
  ];

  const result = selectPreemptionVictims(sessions, 400, capabilities);

  expect("insufficient" in result).toBe(false);
  if (!("insufficient" in result)) {
    expect(result.victims.map((victim) => victim.sessionId)).toEqual(["B", "a", "f", "é"]);
  }
});

test("victim selection stops once retained bytes cover the need", () => {
  const capabilities: SessionRuntimeCapabilities = { gufo: { idleSpill: true } };
  const sessions = [
    candidate({ sessionId: "oldest", idleMs: 100, retainedBytes: 800 }),
    candidate({ sessionId: "middle", idleMs: 50, retainedBytes: 400 }),
  ];

  const result = selectPreemptionVictims(sessions, 700, capabilities);

  expect("insufficient" in result).toBe(false);
  if (!("insufficient" in result)) {
    expect(result.victims.map((victim) => victim.sessionId)).toEqual(["oldest"]);
    expect(result.freedBytes).toBe(800);
  }
});

test("victim selection returns insufficient when eligible retained bytes do not cover the need", () => {
  const capabilities: SessionRuntimeCapabilities = { gufo: { idleSpill: true } };
  const sessions = [
    candidate({ sessionId: "oldest", idleMs: 100, retainedBytes: 500 }),
    candidate({ sessionId: "middle", idleMs: 50, retainedBytes: 100 }),
  ];

  expect(selectPreemptionVictims(sessions, 601, capabilities)).toEqual({ insufficient: true });
});

test("default capabilities disable idle spill for every runtime including gufo", () => {
  expect(Object.keys(DEFAULT_SESSION_RUNTIME_CAPABILITIES).sort()).toEqual([
    "gufo",
    "kapitsa",
    "libosmos",
    "llamacpp",
    "omlx",
    "strata",
    "unknown",
  ]);
  for (const capability of Object.values(DEFAULT_SESSION_RUNTIME_CAPABILITIES)) {
    expect(capability.idleSpill).toBe(false);
  }

  const sessions = [candidate({ sessionId: "idle", idleMs: 1_000, retainedBytes: 1_000 })];
  expect(selectPreemptionVictims(sessions, 1, DEFAULT_SESSION_RUNTIME_CAPABILITIES)).toEqual({
    insufficient: true,
  });
});

test("default capabilities are frozen so idle spill cannot be enabled process-wide at runtime", () => {
  expect(Object.isFrozen(DEFAULT_SESSION_RUNTIME_CAPABILITIES)).toBe(true);
  for (const [runtime, capability] of Object.entries(DEFAULT_SESSION_RUNTIME_CAPABILITIES)) {
    expect({ runtime, frozen: Object.isFrozen(capability) }).toEqual({ runtime, frozen: true });
  }

  const gufo = DEFAULT_SESSION_RUNTIME_CAPABILITIES["gufo"] as { idleSpill: boolean };
  expect(() => {
    gufo.idleSpill = true;
  }).toThrow(TypeError);
  expect(DEFAULT_SESSION_RUNTIME_CAPABILITIES["gufo"]?.idleSpill).toBe(false);
});

test("runtimes without an idle-spill capability are never victims", () => {
  const capabilities: SessionRuntimeCapabilities = { gufo: { idleSpill: true } };
  const sessions = [
    candidate({ sessionId: "llamacpp", runtime: "llamacpp", idleMs: 1_000, retainedBytes: 1_000 }),
    candidate({ sessionId: "unlisted", runtime: "future", idleMs: 900, retainedBytes: 1_000 }),
  ];

  expect(selectPreemptionVictims(sessions, 1, capabilities)).toEqual({ insufficient: true });
});

test("victim selection does not mutate sessions or capabilities", () => {
  const capabilities: SessionRuntimeCapabilities = { gufo: { idleSpill: true } };
  const sessions = [
    candidate({ sessionId: "young", idleMs: 10, retainedBytes: 300 }),
    candidate({ sessionId: "oldest", idleMs: 100, retainedBytes: 500 }),
  ];
  const originalSessions = JSON.stringify(sessions);
  const originalCapabilities = JSON.stringify(capabilities);

  selectPreemptionVictims(sessions, 1, capabilities);

  expect(JSON.stringify(sessions)).toBe(originalSessions);
  expect(JSON.stringify(capabilities)).toBe(originalCapabilities);
});

test("module resolves through the core package subpath export", async () => {
  const pkg = (await Bun.file(new URL("../../package.json", import.meta.url)).json()) as {
    exports: Record<string, string>;
  };
  expect(pkg.exports["./residency/session-phases"]).toBe("./src/residency/session-phases.ts");

  const specifier = "@llamactl/core/residency/session-phases";
  const throughPackage = (await import(specifier)) as Record<string, unknown>;
  expect(throughPackage["SESSION_PHASES"]).toEqual(SESSION_PHASES);
});

test("module stays pure and takes idle time as an input", async () => {
  const source = await Bun.file(
    new URL("../../src/residency/session-phases.ts", import.meta.url),
  ).text();

  expect(source).not.toContain("Date.now");
  expect(source).not.toContain("setTimeout");
  expect(source).not.toContain("Math.random");
});
