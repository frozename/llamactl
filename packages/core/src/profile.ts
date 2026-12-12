import { execSync } from "node:child_process";
import { platform, totalmem } from "node:os";

import type { MachineProfile } from "./types.js";

import { readFileSync } from "./safe-fs.js";

const OMLX_MAX_MODEL_MEMORY_GIB_BY_PROFILE: Record<MachineProfile, number> = {
  "mac-mini-16g": 12,
  balanced: 24,
  "macbook-pro-48g": 32,
  "large-128g": 96,
  "small-16g": 12,
  "standard-48g": 32,
  "large-64g": 48,
  "large-96g": 72,
};

function darwinMemoryBytes(): number | null {
  try {
    const out = execSync("sysctl -n hw.memsize", {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    const n = Number.parseInt(out, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function linuxMemoryBytes(): number | null {
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf8");
    const m = /^MemTotal:\s+(\d+)\s+kB/m.exec(meminfo);
    if (!m?.[1]) return null;
    const kb = Number.parseInt(m[1], 10);
    if (Number.isFinite(kb) && kb > 0) return kb * 1024;
    return null;
  } catch {
    return null;
  }
}

/**
 * Total physical memory in bytes, detected per platform.
 * On platforms other than darwin/linux (or when platform-specific
 * probes fail), falls back to os.totalmem(). Returns null when
 * every probe fails or produces a non-positive / non-finite value.
 */
export function detectMemoryBytes(deps: MemoryProbeDeps = {}): number | null {
  const p = deps.platform ?? process.platform;
  let detected: number | null = null;
  if (p === "darwin") detected = (deps.darwin ?? darwinMemoryBytes)();
  else if (p === "linux") detected = (deps.linux ?? linuxMemoryBytes)();
  if (detected !== null) return detected;
  try {
    const n = (deps.totalmem ?? totalmem)();
    if (Number.isFinite(n) && n > 0) return Math.trunc(n);
  } catch {
    /* ignore */
  }
  return null;
}

/** Optional probe fields passed by callers who already know platform/memory. */
export interface MemoryProbeDeps {
  platform?: NodeJS.Platform;
  darwin?: () => number | null;
  linux?: () => number | null;
  totalmem?: () => number;
}

/** Platform-agnostic machine platform identifier. */
export type MachinePlatform = "darwin" | "linux" | "windows" | "other";

/** Map a NodeJS platform string to a MachinePlatform. */
export function platformFromNode(p: NodeJS.Platform): MachinePlatform {
  if (p === "darwin") return "darwin";
  if (p === "linux") return "linux";
  if (p === "win32") return "windows";
  return "other";
}

/** Descriptive memory tier, separate from the historical profile buckets. */
export type MemoryTier = "16g" | "32g" | "48g" | "64g" | "96g" | "128g+" | "unknown";

/**
 * Classify detected memory independently of the configured tuning profile.
 */
export function memoryTierFromBytes(bytes: number | null): MemoryTier {
  if (bytes === null) return "unknown";
  const GiB = 1024 ** 3;
  if (bytes <= 16 * GiB) return "16g";
  if (bytes <= 32 * GiB) return "32g";
  if (bytes <= 48 * GiB) return "48g";
  if (bytes <= 64 * GiB) return "64g";
  if (bytes <= 96 * GiB) return "96g";
  return "128g+";
}

/** Optional probe fields passed by callers who already know platform/memory. */
export interface MachineProbe {
  platform?: NodeJS.Platform;
  memoryBytes?: number | null;
}

/** Full machine description combining platform, memory tier, and profile. */
export interface MachineDescription {
  platform: MachinePlatform;
  memoryBytes: number | null;
  memoryTier: MemoryTier;
  profile: MachineProfile;
  profileSource: "env" | "detected";
}

/**
 * Describe a machine: platform, memory tier, and profile with source.
 * When probe.memoryBytes is explicitly null, detection is skipped.
 */
export function describeMachine(
  env: NodeJS.ProcessEnv = process.env,
  probe: MachineProbe = {},
): MachineDescription {
  const p = probe.platform ?? platform();
  const memoryBytes =
    "memoryBytes" in probe ? (probe.memoryBytes ?? null) : detectMemoryBytes({ platform: p });
  const override = normalizeProfile(env["LLAMA_CPP_MACHINE_PROFILE"], p);
  const profile = override ?? profileFromMemory(memoryBytes, p);
  const profileSource = override ? "env" : "detected";
  return {
    platform: platformFromNode(p),
    memoryBytes,
    memoryTier: memoryTierFromBytes(memoryBytes),
    profile,
    profileSource,
  };
}

/** Format a MachineDescription into a single-line summary string. */
export function formatMachineSummary(d: MachineDescription): string {
  const memStr =
    d.memoryBytes === null ? "unknown" : `${(d.memoryBytes / 1024 ** 3).toFixed(1)}GiB`;
  return `platform=${d.platform} memory=${memStr} tier=${d.memoryTier} profile=${d.profile} source=${d.profileSource}`;
}

/** Preserve existing Mac bench keys at their original capacities. */
export function profileFromMemory(
  memoryBytes: number | null,
  os: NodeJS.Platform = process.platform,
): MachineProfile {
  switch (memoryTierFromBytes(memoryBytes)) {
    case "16g":
      return os === "darwin" ? "mac-mini-16g" : "small-16g";
    case "32g":
    case "unknown":
      return "balanced";
    case "48g":
      return os === "darwin" ? "macbook-pro-48g" : "standard-48g";
    case "64g":
      return "large-64g";
    case "96g":
      return "large-96g";
    case "128g+":
      return "large-128g";
  }
}

export type TuningProfile = "mac-mini-16g" | "balanced" | "macbook-pro-48g" | "large-128g";

/** New capacities reuse the established model and context defaults for their class. */
export function tuningProfile(profile: MachineProfile): TuningProfile {
  switch (profile) {
    case "small-16g":
      return "mac-mini-16g";
    case "standard-48g":
    case "large-64g":
      return "macbook-pro-48g";
    case "large-96g":
      return "large-128g";
    case "mac-mini-16g":
    case "balanced":
    case "macbook-pro-48g":
    case "large-128g":
      return profile;
  }
}

/** Normalise any user-facing alias onto the canonical profile name. */
export function normalizeProfile(
  raw: string | undefined,
  os: NodeJS.Platform = process.platform,
): MachineProfile | null {
  if (!raw) return null;
  switch (raw) {
    case "mac-mini-16g":
    case "mini":
      return "mac-mini-16g";
    case "16g":
      return os === "darwin" ? "mac-mini-16g" : "small-16g";
    case "balanced":
    case "mid":
    case "32g":
      return "balanced";
    case "macbook-pro-48g":
    case "macbook-pro":
    case "mbp":
    case "laptop":
    case "desktop-48g":
    case "desktop":
    case "best":
      return "macbook-pro-48g";
    case "48g":
      return os === "darwin" ? "macbook-pro-48g" : "standard-48g";
    case "small-16g":
    case "standard-48g":
      return raw;
    case "large-64g":
    case "64g":
      return "large-64g";
    case "large-96g":
    case "96g":
      return "large-96g";
    case "large-128g":
    case "large":
    case "128g":
    case "128g+":
      return "large-128g";
    default:
      return null;
  }
}

/**
 * Resolve the active profile from env, falling back to hardware detection.
 * Canonical entry point used by env.resolveEnv and any command that needs
 * the current machine profile without reading the environment directly.
 */
export function resolveProfile(env: NodeJS.ProcessEnv = process.env): MachineProfile {
  const override = normalizeProfile(env["LLAMA_CPP_MACHINE_PROFILE"]);
  if (override) return override;
  return profileFromMemory(detectMemoryBytes());
}

/** Default oMLX max-model-memory cap by machine profile, in GiB. */
export function defaultOmlxMemoryGiBForProfile(profile: MachineProfile): number {
  return OMLX_MAX_MODEL_MEMORY_GIB_BY_PROFILE[profile];
}
