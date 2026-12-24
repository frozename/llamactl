// Fleet reasoning-effort vocabulary and per-model native translation tables.

export const FLEET_EFFORT_INPUTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type FleetEffortInput = (typeof FLEET_EFFORT_INPUTS)[number];

export interface ReasoningTable {
  id: string;
  native: readonly string[];
  default: string;
  fleetMap: Record<FleetEffortInput, string>;
  thinkingOff: string;
}

export const QWEN4_TABLE: ReasoningTable = {
  id: "qwen4",
  native: ["off", "low", "high", "xhigh"],
  default: "high",
  fleetMap: {
    none: "off",
    minimal: "off",
    low: "low",
    medium: "high",
    high: "high",
    xhigh: "xhigh",
    max: "xhigh",
  },
  thinkingOff: "off",
};

export const MINICPM5_TABLE: ReasoningTable = {
  id: "minicpm5",
  native: ["none", "high"],
  default: "high",
  fleetMap: {
    none: "none",
    minimal: "none",
    low: "high",
    medium: "high",
    high: "high",
    xhigh: "high",
    max: "high",
  },
  thinkingOff: "none",
};

export const REASONING_TABLES = {
  qwen4: QWEN4_TABLE,
  minicpm5: MINICPM5_TABLE,
} as const satisfies Record<string, ReasoningTable>;

export interface NormalisedEffort {
  native: string;
}

export interface UnsupportedReasoningEffortRefusal {
  refusal: "unsupported-reasoning-effort";
  allowed: readonly string[];
}

export type NormaliseEffortResult = NormalisedEffort | UnsupportedReasoningEffortRefusal;

export type EffectiveEffortSource =
  | "forced"
  | "kwargs"
  | "top-level"
  | "translated"
  | "enable-thinking"
  | "profile-default"
  | "table-default";

export interface EffectiveEffortInput {
  forced?: string;
  kwargsEffort?: string;
  topLevelEffort?: string;
  translatedEffort?: string;
  enableThinking?: boolean;
  profileDefault?: string;
}

export interface ResolvedEffort {
  native: string;
  source: EffectiveEffortSource;
  clientValue?: string;
}

export interface ConflictingReasoningControlsRefusal {
  refusal: "conflicting-reasoning-controls";
}

export type ResolveEffectiveEffortResult =
  | ResolvedEffort
  | UnsupportedReasoningEffortRefusal
  | ConflictingReasoningControlsRefusal;

const FLEET_EFFORT_INPUT_SET: ReadonlySet<string> = new Set(FLEET_EFFORT_INPUTS);

function isFleetEffortInput(value: string): value is FleetEffortInput {
  return FLEET_EFFORT_INPUT_SET.has(value);
}

function acceptedInputs(table: ReasoningTable): string[] {
  return [...new Set([...FLEET_EFFORT_INPUTS, ...table.native])].sort();
}

function unsupportedEffort(table: ReasoningTable): UnsupportedReasoningEffortRefusal {
  return { refusal: "unsupported-reasoning-effort", allowed: acceptedInputs(table) };
}

export function normaliseEffort(table: ReasoningTable, value: string): NormaliseEffortResult {
  if (isFleetEffortInput(value)) {
    return { native: table.fleetMap[value] };
  }
  if (table.native.includes(value)) {
    return { native: value };
  }
  return unsupportedEffort(table);
}

type ExplicitEffort = {
  value: string;
  source: "kwargs" | "top-level" | "translated";
};

function firstExplicitEffort(input: EffectiveEffortInput): ExplicitEffort | undefined {
  if (input.kwargsEffort !== undefined) {
    return { value: input.kwargsEffort, source: "kwargs" };
  }
  if (input.topLevelEffort !== undefined) {
    return { value: input.topLevelEffort, source: "top-level" };
  }
  if (input.translatedEffort !== undefined) {
    return { value: input.translatedEffort, source: "translated" };
  }
  return undefined;
}

function conflictsWithEnableThinking(
  native: string,
  enableThinking: boolean,
  table: ReasoningTable,
): boolean {
  const thinkingOff = native === table.thinkingOff;
  return (enableThinking && thinkingOff) || (!enableThinking && !thinkingOff);
}

function resolvedEffort(
  native: string,
  source: EffectiveEffortSource,
  clientValue?: string,
): ResolvedEffort {
  if (clientValue === undefined) {
    return { native, source };
  }
  return { native, source, clientValue };
}

function resolveForcedEffort(
  value: string,
  table: ReasoningTable,
  clientValue: string | undefined,
): ResolveEffectiveEffortResult {
  const forced = normaliseEffort(table, value);
  if ("refusal" in forced) {
    return forced;
  }
  return resolvedEffort(forced.native, "forced", clientValue);
}

function resolveExplicitEffort(
  explicit: ExplicitEffort,
  enableThinking: boolean | undefined,
  table: ReasoningTable,
): ResolveEffectiveEffortResult {
  const effort = normaliseEffort(table, explicit.value);
  if ("refusal" in effort) {
    return effort;
  }
  if (
    enableThinking !== undefined &&
    conflictsWithEnableThinking(effort.native, enableThinking, table)
  ) {
    return { refusal: "conflicting-reasoning-controls" };
  }
  return resolvedEffort(effort.native, explicit.source, explicit.value);
}

function resolveProfileDefaultEffort(
  value: string,
  table: ReasoningTable,
): ResolveEffectiveEffortResult {
  const profileDefault = normaliseEffort(table, value);
  if ("refusal" in profileDefault) {
    return profileDefault;
  }
  return resolvedEffort(profileDefault.native, "profile-default");
}

export function resolveEffectiveEffort(
  input: EffectiveEffortInput,
  table: ReasoningTable,
): ResolveEffectiveEffortResult {
  const explicit = firstExplicitEffort(input);

  if (input.forced !== undefined) {
    return resolveForcedEffort(input.forced, table, explicit?.value);
  }
  if (explicit !== undefined) {
    return resolveExplicitEffort(explicit, input.enableThinking, table);
  }
  if (input.enableThinking === false) {
    return resolvedEffort(table.thinkingOff, "enable-thinking");
  }
  if (input.enableThinking === true) {
    return resolvedEffort(table.default, "enable-thinking");
  }
  if (input.profileDefault !== undefined) {
    return resolveProfileDefaultEffort(input.profileDefault, table);
  }
  return resolvedEffort(table.default, "table-default");
}
