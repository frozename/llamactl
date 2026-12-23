import { z } from "zod";

import type { DataPlaneVerb } from "./verbs.js";

import { Identifier } from "./text.js";

export const SandboxKindSchema = z.enum([
  "check",
  "build",
  "terminal",
  "agent",
  "eval",
  "service",
  "scratch",
  "macos-ui",
]);
export const FlavourSchema = z.enum([
  "linux-container",
  "darwin-native",
  "linux-guest",
  "darwin-vm",
]);
export const OsSchema = z.enum(["linux", "darwin"]);
export const EpochSSchema = z.int();
export const NonnegativeInt = z.int().nonnegative();
export const PositiveInt = z.int().positive();

export const LeaseIdSchema = Identifier;

const semverPart = /^[0-9A-Za-z-]+$/;
const semverNumber = /^(?:0|[1-9][0-9]*)$/;

function isPrereleasePart(value: string): boolean {
  return semverPart.test(value) && (/[A-Za-z-]/.test(value) || semverNumber.test(value));
}

function isExactSemVer(value: string): boolean {
  const [release, metadata, ...extra] = value.split("+");
  if (
    release === undefined ||
    extra.length > 0 ||
    (metadata !== undefined && !metadata.split(".").every((part) => semverPart.test(part)))
  ) {
    return false;
  }
  const dash = release.indexOf("-");
  const parts = (dash === -1 ? release : release.slice(0, dash)).split(".");
  return (
    parts.length === 3 &&
    parts.every((part) => semverNumber.test(part)) &&
    (dash === -1 ||
      release
        .slice(dash + 1)
        .split(".")
        .every(isPrereleasePart))
  );
}

export const BunVersion = z.string().refine(isExactSemVer, "Expected an exact SemVer version");

export function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}

export const ResourcesSchema = z.strictObject({
  memGiB: z.number().positive(),
  cpuPct: PositiveInt,
  pids: PositiveInt,
  timeoutS: PositiveInt,
  outputMaxBytes: PositiveInt,
});

export const NetworkPolicySchema = z.strictObject({
  runtime: z.enum(["none", "brokered", "lease-private", "open"]),
  prepare: z.enum(["none", "registry"]),
});

export type SandboxKind = z.infer<typeof SandboxKindSchema>;
type Flavour = z.infer<typeof FlavourSchema>;
export const FLAVOUR_OS = Object.freeze({
  "linux-container": "linux",
  "darwin-native": "darwin",
  "linux-guest": "linux",
  "darwin-vm": "darwin",
} satisfies Record<Flavour, z.infer<typeof OsSchema>>);
// Host OS of each flavour's backend, per the docs/architecture.md flavours table.
export const FLAVOUR_HOST_OS = Object.freeze({
  "linux-container": "linux",
  "darwin-native": "darwin",
  "linux-guest": "darwin",
  "darwin-vm": "darwin",
} satisfies Record<Flavour, z.infer<typeof OsSchema>>);

export type EpochS = z.infer<typeof EpochSSchema>;
export type Resources = z.infer<typeof ResourcesSchema>;
export type NetworkPolicy = z.infer<typeof NetworkPolicySchema>;

type KindPolicy = {
  flavours: readonly Flavour[];
  maxTtlS: number;
  workspaceVerbs: readonly DataPlaneVerb[];
} & (
  | { runtime: "none"; preemptible: boolean }
  | { runtime: "brokered" | "lease-private"; preemptible?: never }
);

const commonVerbs = new Set<DataPlaneVerb>(["hello", "version", "probe", "exec", "run", "signal"]);
const syncVerbs = ["sync-plan", "sync-apply", "prepare"] as const;
const gitVerbs = ["git-in", "prepare", "sync-out"] as const;

const policy: Record<SandboxKind, KindPolicy> = {
  check: {
    flavours: ["linux-container", "darwin-native"],
    runtime: "none",
    maxTtlS: 900,
    preemptible: true,
    workspaceVerbs: syncVerbs,
  },
  build: {
    flavours: ["linux-container", "darwin-native"],
    runtime: "none",
    maxTtlS: 1800,
    preemptible: true,
    workspaceVerbs: syncVerbs,
  },
  terminal: {
    flavours: ["linux-container", "linux-guest"],
    runtime: "none",
    maxTtlS: Infinity,
    preemptible: false,
    workspaceVerbs: gitVerbs,
  },
  agent: {
    flavours: ["linux-container", "linux-guest"],
    runtime: "brokered",
    maxTtlS: 3600,
    workspaceVerbs: [...gitVerbs, "fs", "attach"],
  },
  eval: {
    flavours: ["linux-container"],
    runtime: "brokered",
    maxTtlS: 7200,
    workspaceVerbs: syncVerbs,
  },
  service: {
    flavours: ["linux-container"],
    runtime: "lease-private",
    maxTtlS: 14400,
    workspaceVerbs: [],
  },
  scratch: {
    flavours: ["linux-container"],
    runtime: "none",
    maxTtlS: 7200,
    preemptible: true,
    workspaceVerbs: gitVerbs,
  },
  "macos-ui": {
    flavours: ["darwin-vm"],
    runtime: "brokered",
    maxTtlS: 7200,
    workspaceVerbs: syncVerbs,
  },
};

export function isOfferedKind(kind: SandboxKind): boolean {
  return policy[kind].runtime === "none";
}

export function isKindFlavour({ kind, flavour }: { kind: SandboxKind; flavour: Flavour }): boolean {
  return isOfferedKind(kind) && policy[kind].flavours.includes(flavour);
}

export function isKindPreemptibility({
  kind,
  preemptible,
}: {
  kind: SandboxKind;
  preemptible: boolean;
}): boolean {
  return policy[kind].preemptible === preemptible;
}

export function hasKindVerbs({
  kind,
  verbs,
}: {
  kind: SandboxKind;
  verbs: readonly DataPlaneVerb[];
}): boolean {
  const { workspaceVerbs } = policy[kind];
  // The node checks the separate maintenance grant for gc on every call.
  return (
    isOfferedKind(kind) &&
    verbs.every((verb) => verb === "gc" || commonVerbs.has(verb) || workspaceVerbs.includes(verb))
  );
}

export const SandboxClassSchema = z
  .strictObject({
    id: Identifier,
    kind: SandboxKindSchema,
    flavours: z.tuple([FlavourSchema], FlavourSchema).refine(unique, "Duplicate class flavour"),
    limits: ResourcesSchema,
    maxTtlS: PositiveInt,
    idleTtlS: PositiveInt.optional(),
    network: NetworkPolicySchema,
  })
  .refine((value) => {
    const bounds = policy[value.kind];
    const maxTtlS = value.kind === "terminal" ? value.limits.timeoutS + 60 : bounds.maxTtlS;
    return (
      value.maxTtlS <= maxTtlS &&
      value.network.runtime === bounds.runtime &&
      (value.network.prepare === "none" || value.kind === "check" || value.kind === "build") &&
      value.flavours.every((flavour) => bounds.flavours.includes(flavour))
    );
  }, "Class exceeds the kind policy")
  .refine(
    ({ kind, maxTtlS, idleTtlS }) =>
      kind === "scratch"
        ? idleTtlS !== undefined && idleTtlS <= Math.min(1800, maxTtlS)
        : idleTtlS === undefined,
    "Only scratch has an idle TTL, bounded by its total TTL and 1800 seconds",
  );

export const ToolchainsSchema = z.strictObject({
  bun: z.array(BunVersion).refine(unique, "Duplicate Bun version"),
});

export type SandboxClass = z.infer<typeof SandboxClassSchema>;
export type Toolchains = z.infer<typeof ToolchainsSchema>;
