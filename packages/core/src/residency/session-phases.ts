/**
 * Tool-idle session phase machine and conservative victim selection. Pure:
 * callers supply idle clocks and retained-byte charges computed elsewhere.
 */

import type { EngineName } from "../engines/types.js";

export const SESSION_PHASES = [
  "QUEUED",
  "PREFILL",
  "DECODING",
  "WAITING_FOR_TOOL",
  "SUSPENDED",
  "RESTORING",
  "CLOSED",
] as const;

export type SessionPhase = (typeof SESSION_PHASES)[number];

export const SESSION_PHASE_TRANSITIONS: Readonly<Record<SessionPhase, readonly SessionPhase[]>> = {
  QUEUED: ["PREFILL", "CLOSED"],
  PREFILL: ["DECODING", "CLOSED"],
  DECODING: ["WAITING_FOR_TOOL", "CLOSED"],
  WAITING_FOR_TOOL: ["PREFILL", "SUSPENDED", "CLOSED"],
  SUSPENDED: ["RESTORING", "CLOSED"],
  RESTORING: ["PREFILL", "CLOSED"],
  CLOSED: [],
};

export type SessionPhaseTransitionDecision =
  | { ok: true }
  | {
      ok: false;
      reason: "IllegalTransition";
      detail: string;
      from: SessionPhase;
      to: SessionPhase;
    };

export interface SessionPrefixSnapshot {
  phase: SessionPhase;
  effort?: string;
  prefixTokens?: number;
  restoreCompleted?: boolean;
}

export type SessionRuntimeCapability = Readonly<{
  idleSpill: boolean;
}>;

export type SessionRuntimeCapabilities = Readonly<Record<string, SessionRuntimeCapability>>;

// Every registered engine must have an explicit default, so adding one to
// EngineName fails typecheck here until its idle-spill stance is chosen.
// gufo is the eval runtime; unknown covers sessions whose runtime is unresolved.
type DefaultCapabilityRuntime = EngineName | "gufo" | "unknown";

// Each entry is frozen too: a shallow freeze would let a cast-away-Readonly
// write turn idle spill on for every caller sharing these defaults.
export const DEFAULT_SESSION_RUNTIME_CAPABILITIES: SessionRuntimeCapabilities = Object.freeze({
  gufo: Object.freeze({ idleSpill: false }),
  kapitsa: Object.freeze({ idleSpill: false }),
  libosmos: Object.freeze({ idleSpill: false }),
  llamacpp: Object.freeze({ idleSpill: false }),
  omlx: Object.freeze({ idleSpill: false }),
  strata: Object.freeze({ idleSpill: false }),
  unknown: Object.freeze({ idleSpill: false }),
} satisfies Record<DefaultCapabilityRuntime, SessionRuntimeCapability>);

export interface SessionPreemptionCandidate {
  sessionId: string;
  runtime: string;
  phase: SessionPhase;
  idleMs: number;
  retainedBytes: number;
}

export type PreemptionVictimSelection<
  T extends SessionPreemptionCandidate = SessionPreemptionCandidate,
> = { victims: T[]; freedBytes: number } | { insufficient: true };

function includesValue(values: readonly unknown[], value: unknown): boolean {
  return values.includes(value);
}

export function isSessionPhase(value: unknown): value is SessionPhase {
  return includesValue(SESSION_PHASES, value);
}

export function isLegalSessionPhaseTransition(from: SessionPhase, to: SessionPhase): boolean {
  return includesValue(SESSION_PHASE_TRANSITIONS[from], to);
}

export function evaluateSessionPhaseTransition(
  from: SessionPhase,
  to: SessionPhase,
): SessionPhaseTransitionDecision {
  if (isLegalSessionPhaseTransition(from, to)) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: "IllegalTransition",
    detail: `session phase transition ${from} -> ${to} is not legal`,
    from,
    to,
  };
}

export function reusablePrefixTokens(session: SessionPrefixSnapshot, effort: string): number {
  const prefixTokens = session.prefixTokens ?? 0;
  if (!Number.isSafeInteger(prefixTokens) || prefixTokens <= 0) {
    return 0;
  }
  if (session.effort === undefined || session.effort !== effort) {
    return 0;
  }
  if (session.phase === "WAITING_FOR_TOOL") {
    return prefixTokens;
  }
  // RESTORING -> PREFILL is the only edge a completed restore takes, so the
  // flag counts only there; elsewhere it is stale.
  if (session.phase === "PREFILL" && session.restoreCompleted === true) {
    return prefixTokens;
  }
  return 0;
}

function usableRetainedBytes(session: SessionPreemptionCandidate): number {
  return Number.isFinite(session.retainedBytes) && session.retainedBytes > 0
    ? session.retainedBytes
    : 0;
}

function idleMsOf(session: SessionPreemptionCandidate): number {
  return Number.isFinite(session.idleMs) ? session.idleMs : 0;
}

export function selectPreemptionVictims<T extends SessionPreemptionCandidate>(
  sessions: readonly T[],
  neededBytes: number,
  capabilities: SessionRuntimeCapabilities,
): PreemptionVictimSelection<T> {
  if (neededBytes <= 0) {
    return { victims: [], freedBytes: 0 };
  }

  const eligible = sessions
    .filter(
      (session) =>
        session.phase === "WAITING_FOR_TOOL" &&
        capabilities[session.runtime]?.idleSpill === true &&
        usableRetainedBytes(session) > 0,
    )
    // Code-unit tie-break: localeCompare would order equally idle sessions
    // differently on hosts with different collation locales.
    .sort(
      (a, b) =>
        idleMsOf(b) - idleMsOf(a) ||
        (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0),
    );

  const victims: T[] = [];
  let freedBytes = 0;
  for (const session of eligible) {
    if (freedBytes >= neededBytes) {
      break;
    }
    victims.push(session);
    freedBytes += usableRetainedBytes(session);
  }

  return freedBytes >= neededBytes ? { victims, freedBytes } : { insufficient: true };
}
