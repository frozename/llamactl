import type { HFModelInfo } from "./schemas.js";
import type { MachineProfile, ModelClass, ResolvedEnv } from "./types.js";

import {
  type CuratedStatus,
  curatedStatusForRepoFile,
  findByRepoFile,
  relFromRepoAndFile,
  repoKnown,
} from "./catalog.js";
import { resolveEnv } from "./env.js";
import {
  fetchDiscoveryFeed,
  fetchModelInfo,
  fetchRepoTree,
  fileSizeFromTree,
  humanSize,
  mmprojFileForRepo,
} from "./hf.js";
import { normalizeProfile, tuningProfile, type TuningProfile } from "./profile.js";
import { quantFromRel } from "./quant.js";

export type DiscoveryFilter =
  | "all"
  | "other"
  | "new"
  | "curated"
  | "known"
  | "reasoning"
  | "multimodal"
  | "general"
  | "fits-16g"
  | "fits-32g"
  | "fits-48g"
  | "fits-128g"
  | (string & {});

export type DiscoveryFit = "excellent" | "good" | "fair" | "poor" | "unknown";

export interface DiscoveryRow {
  fit: DiscoveryFit;
  fitScore: number;
  class: ModelClass;
  catalogStatus: CuratedStatus;
  repo: string;
  file: string;
  rel: string;
  quant: string;
  downloads: number;
  likes: number;
  updated: string;
  pipeline: string;
  estimatedSize: string;
  visionStatus: "ready" | "needs-mmproj" | "text";
}

export interface DiscoveryResult {
  filter: DiscoveryFilter;
  profile: MachineProfile;
  author: string;
  limit: number;
  rows: DiscoveryRow[];
}

// ---- profile resolution ------------------------------------------------

/**
 * Pick the effective machine profile for discovery. `fits-*` filters
 * force their corresponding profile so "does this fit a 16 GiB Mac?"
 * always evaluates against the 16 GiB envelope even when called from a
 * bigger machine. Everything else honours the user's requested profile
 * (or falls back to the current environment).
 */
export function profileForDiscovery(
  filter: string | undefined,
  requested: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): MachineProfile {
  if (filter === "fits-16g") return "mac-mini-16g";
  if (filter === "fits-32g") return "balanced";
  if (filter === "fits-48g") return "macbook-pro-48g";
  if (filter === "fits-128g") return "large-128g";
  const resolved = resolveEnv(env);
  if (!requested || requested === "current") {
    return normalizeProfile(resolved.LLAMA_CPP_MACHINE_PROFILE) ?? "macbook-pro-48g";
  }
  return normalizeProfile(requested) ?? "macbook-pro-48g";
}

// ---- classification ---------------------------------------------------

/**
 * Classify a repo into {multimodal, reasoning, general}. Mirrors
 * `_llama_discovery_classify_repo`: pipeline_tag=image-text-to-text
 * short-circuits to multimodal; otherwise tag substrings or repo-name
 * heuristics decide. Matching is case-insensitive everywhere. The
 * glm-5 repo hint (#515) has no counterpart in the shell helper yet.
 */
export function classifyRepo(repo: string, pipeline: string, tags: string): ModelClass {
  const repoL = repo.toLowerCase();
  const pipelineL = pipeline.toLowerCase();
  const tagsL = tags.toLowerCase();

  if (pipelineL === "image-text-to-text") return "multimodal";

  if (tagsL.includes("vision") || tagsL.includes("multimodal")) return "multimodal";
  if (repoL.includes("gemma-4-")) return "multimodal";

  if (
    tagsL.includes("reasoning") ||
    tagsL.includes("thinking") ||
    repoL.includes("deepseek") ||
    repoL.includes("glm-5") ||
    repoL.includes("qwq") ||
    repoL.includes("qwen") ||
    repoL.includes("r1")
  ) {
    return "reasoning";
  }

  return "general";
}

// ---- quant ladder -----------------------------------------------------

/**
 * Preference ladder used to pick a quant from an HF repo's sibling list.
 * Small-machine profiles prefer smaller quants; bigger machines jump
 * straight to UD-Q4_K_XL (the best all-rounder for plenty of RAM).
 * Matches `_llama_discovery_pick_file` in the shell.
 */
const QUANT_PREFS: Record<TuningProfile, readonly string[]> = {
  "mac-mini-16g": [
    "UD-Q3_K_S.gguf",
    "UD-Q3_K_M.gguf",
    "UD-Q4_K_M.gguf",
    "UD-Q4_K_XL.gguf",
    "Q4_K_M.gguf",
    "Q8_0.gguf",
    "UD-Q5_K_XL.gguf",
  ],
  balanced: [
    "UD-Q4_K_M.gguf",
    "UD-Q4_K_XL.gguf",
    "Q4_K_M.gguf",
    "UD-Q3_K_M.gguf",
    "Q8_0.gguf",
    "UD-Q5_K_XL.gguf",
  ],
  "macbook-pro-48g": [
    "UD-Q4_K_XL.gguf",
    "UD-Q5_K_XL.gguf",
    "UD-Q4_K_M.gguf",
    "Q4_K_M.gguf",
    "Q8_0.gguf",
    "UD-Q6_K_XL.gguf",
  ],
  "large-128g": [
    "UD-Q4_K_XL.gguf",
    "UD-Q5_K_XL.gguf",
    "UD-Q4_K_M.gguf",
    "Q4_K_M.gguf",
    "Q8_0.gguf",
    "UD-Q6_K_XL.gguf",
  ],
} as const;

/**
 * Pick the best-matching file from a list of GGUF sibling names for a
 * given profile. Walks the preference ladder top-to-bottom and returns
 * the first sibling whose name contains the current preference string.
 * Falls back to the first sibling in the list when nothing matches.
 */
export function pickFile(profile: MachineProfile, siblings: readonly string[]): string | null {
  if (siblings.length === 0) return null;
  const prefs = QUANT_PREFS[tuningProfile(profile)];
  for (const pref of prefs) {
    const hit = siblings.find((s) => s.includes(pref));
    if (hit) return hit;
  }
  return siblings[0] ?? null;
}

/**
 * Extract the GGUF sibling names from an HF model-info that llamactl
 * considers usable: `.gguf` files that aren't mmproj sidecars, aren't
 * inside bf16/fp16/f16 subdirs, and aren't multi-part shards. Matches
 * the jq filter in the shell discovery feed loop.
 */
export function eligibleGgufSiblings(info: HFModelInfo): string[] {
  const siblings = info.siblings ?? [];
  const out: string[] = [];
  for (const sib of siblings) {
    const name = sib.rfilename;
    if (!/\.gguf$/i.test(name)) continue;
    if (name.toLowerCase().includes("mmproj")) continue;
    if (/(?:^|\/)(?:bf16|fp16|f16)\//i.test(name)) continue;
    if (/-\d{5}-of-\d{5}\.gguf$/i.test(name)) continue;
    out.push(name);
  }
  return out;
}

// ---- size + fit -------------------------------------------------------

/**
 * Estimate the on-disk footprint for a candidate: the picked quant's
 * size, plus the mmproj sidecar size when the repo is multimodal. Uses
 * the cached repo tree so the estimate is accurate to the byte on warm
 * HF data, and returns null when we can't determine a number (stale
 * cache miss, file absent from tree, etc.).
 */
export async function estimatedBytes(
  repo: string,
  file: string,
  klass: ModelClass,
): Promise<number | null> {
  const tree = await fetchRepoTree(repo);
  if (!tree) return null;
  const modelBytes = fileSizeFromTree(tree, file);
  if (modelBytes === null) return null;

  let total = modelBytes;
  if (klass === "multimodal") {
    const info = await fetchModelInfo(repo);
    if (info) {
      const mmproj = mmprojFileForRepo(info);
      if (mmproj) {
        const mmprojBytes = fileSizeFromTree(tree, mmproj);
        if (mmprojBytes !== null) total += mmprojBytes;
      }
    }
  }
  return total;
}

const GIB = 1024 * 1024 * 1024;

const SIZE_TIERS: Record<MachineProfile, { excellent: number; good: number; fair: number }> = {
  "mac-mini-16g": { excellent: 8.5, good: 12.5, fair: 16.5 },
  balanced: { excellent: 20.0, good: 28.0, fair: 36.0 },
  "macbook-pro-48g": { excellent: 30.0, good: 42.0, fair: 52.0 },
  "small-16g": { excellent: 8.5, good: 12.5, fair: 16.5 },
  "standard-48g": { excellent: 30, good: 42, fair: 52 },
  "large-64g": { excellent: 36, good: 48, fair: 56 },
  "large-96g": { excellent: 54, good: 72, fair: 84 },
  "large-128g": { excellent: 72.0, good: 96.0, fair: 112.0 },
};

function sizeFit(gib: number, profile: MachineProfile): DiscoveryFit {
  const t = SIZE_TIERS[profile];
  if (gib <= t.excellent) return "excellent";
  if (gib <= t.good) return "good";
  if (gib <= t.fair) return "fair";
  return "poor";
}

function quantFallbackFit(file: string): DiscoveryFit {
  const f = file;
  if (/Q2|Q3_K_S|Q3_K_M/.test(f)) return "good";
  if (/Q4_K_M|UD-Q4_K_M|UD-Q4_K_XL/.test(f)) return "excellent";
  if (/Q5|Q6/.test(f)) return "good";
  if (f.includes("Q8_0")) return "fair";
  return "fair";
}

/**
 * Apply the repo-name + quant overrides the shell layers on top of the
 * size-tier baseline. Keeps unusual combinations honest: a Q2 on a
 * mac-mini is upgraded to `excellent`, a 70B+ on anything smaller than
 * the 48 GiB machine is clamped to `poor`.
 */
function macMini16gOverrides(base: DiscoveryFit, repoL: string, file: string): DiscoveryFit {
  let fit = base;
  if (/Q2|Q3_K_S|Q3_K_M/.test(file)) fit = "excellent";
  else if (/Q4_K_M|UD-Q4_K_M|UD-Q4_K_XL/.test(file)) fit = "good";
  else if (file.includes("Q8_0")) fit = "fair";

  if (/35b-a3b|31b|27b|26b/.test(repoL)) {
    return /Q2|Q3_K_S|Q3_K_M/.test(file) ? "good" : "poor";
  }
  if (/671b|405b|123b|120b|72b|70b|v3|v4/.test(repoL)) {
    return "poor";
  }
  return fit;
}

function balancedOverrides(base: DiscoveryFit, repoL: string, file: string): DiscoveryFit {
  let fit = base;
  if (file.includes("Q2")) fit = "fair";
  else if (/Q3_K_S|Q3_K_M/.test(file)) fit = "good";
  else if (/Q4_K_M|UD-Q4_K_M|UD-Q4_K_XL/.test(file)) fit = "excellent";

  if (/671b|405b|123b|120b|72b|70b/.test(repoL)) return "poor";
  return fit;
}

function applyRepoQuantOverrides(
  base: DiscoveryFit,
  profile: MachineProfile,
  repoL: string,
  file: string,
): DiscoveryFit {
  switch (tuningProfile(profile)) {
    case "mac-mini-16g":
      return macMini16gOverrides(base, repoL, file);
    case "balanced":
      return balancedOverrides(base, repoL, file);
    case "macbook-pro-48g":
      return /671b|405b|123b|120b/.test(repoL) ? "poor" : base;
    case "large-128g":
      return /671b|405b/.test(repoL) ? "poor" : base;
  }
}

/**
 * Final fit heuristic. Catalog-declared resident memory beats the tree
 * probe: when a catalog row for this (repo, file) declares
 * `memory.residentGiB`, the fit is that number's size tier with only the
 * family-wide "poor" ceilings applied (see `applyDeclaredFit`). No byte
 * estimate is used, and no override that would improve the fit applies,
 * including quant-name upgrades and the deepseek reasoning clamp path,
 * because the declared memory takes priority.
 * Otherwise combines (a) size-tier classification when the repo tree
 * yielded a real byte count, (b) a quant-pattern fallback when we can't
 * compute bytes, (c) per-profile repo overrides, and (d) a hard clamp
 * on known-too-big multimodal/deepseek families. The deepseek-v4 clamp
 * matches whole versions only (#515), so v4.1 and other v4.x releases
 * are no longer swallowed; deepseek-v3 and the multimodal 72b/70b
 * clamps are unchanged.
 */
export async function discoveryFit(
  profile: MachineProfile,
  repo: string,
  klass: ModelClass,
  file: string,
): Promise<DiscoveryFit> {
  if (!file) return "unknown";

  const repoL = repo.toLowerCase();
  const declared = findByRepoFile(repo, file)?.memory?.residentGiB;
  if (typeof declared === "number") {
    return applyDeclaredFit(sizeFit(declared, profile), profile, repoL);
  }

  let fit: DiscoveryFit = "unknown";
  const bytes = await estimatedBytes(repo, file, klass);
  if (bytes !== null) {
    fit = sizeFit(bytes / GIB, profile);
  } else {
    fit = quantFallbackFit(file);
  }

  fit = applyRepoQuantOverrides(fit, profile, repoL, file);

  if (
    (klass === "reasoning" &&
      (repoL.includes("deepseek-v3") || /deepseek-v4(?![.\d])/.test(repoL))) ||
    (klass === "multimodal" && (repoL.includes("72b") || repoL.includes("70b")))
  ) {
    fit = "poor";
  }

  return fit;
}

export function fitScore(fit: DiscoveryFit): number {
  switch (fit) {
    case "excellent":
      return 5;
    case "good":
      return 4;
    case "fair":
      return 3;
    case "poor":
      return 2;
    case "unknown":
      return 1;
  }
}

// ---- filter semantics -------------------------------------------------

/**
 * Decide whether a (class, repo, fit) triple matches the requested
 * discovery filter. Mirrors `_llama_discovery_filter_matches` exactly,
 * including the fallthrough that accepts any filter value appearing in
 * the class or repo path.
 */
export function filterMatches(
  filter: string,
  klass: ModelClass,
  repo: string,
  fit: DiscoveryFit,
): boolean {
  switch (filter) {
    case "all":
    case "":
      return true;
    case "other":
    case "new":
      return !repoKnown(repo);
    case "curated":
    case "known":
      return repoKnown(repo);
    case "reasoning":
    case "multimodal":
    case "general":
      return klass === filter;
    // fits-128g has no counterpart in shell/llamactl.zsh yet.
    case "fits-16g":
    case "fits-32g":
    case "fits-48g":
    case "fits-128g":
      return fit === "excellent" || fit === "good";
    default: {
      if (klass === filter) return true;
      // Real HF repo names are mixed-case (`unsloth/Qwen3.6-27B-GGUF`);
      // operators type lowercase filters (`discover qwen3`). Lowercase
      // both sides so the substring fallthrough catches the natural
      // case-insensitive intent. Class equality above stays exact since
      // both sides come from the same internal vocabulary.
      return repo.toLowerCase().includes(filter.toLowerCase());
    }
  }
}

// ---- top-level orchestrator -------------------------------------------

export interface DiscoverOptions {
  filter?: string;
  requestedProfile?: string;
  limit?: number;
  author?: string;
  search?: string;
}

function resolveVisionStatus(
  klass: ModelClass,
  mmproj: string | null,
): DiscoveryRow["visionStatus"] {
  if (klass !== "multimodal") return "text";
  return mmproj ? "ready" : "needs-mmproj";
}

/**
 * Classify + pick + fit one feed entry. Returns null when the repo has
 * no eligible GGUF candidate or doesn't match the requested filter.
 */
async function buildDiscoveryRow(
  repoInfo: HFModelInfo,
  filter: string,
  profile: MachineProfile,
  resolved: ResolvedEnv,
  env: NodeJS.ProcessEnv,
): Promise<DiscoveryRow | null> {
  const repo = repoInfo.id;
  if (!repo) return null;
  const siblings = eligibleGgufSiblings(repoInfo);
  if (siblings.length === 0) return null;

  const pipeline = repoInfo.pipeline_tag ?? repoInfo.pipelineTag ?? "";
  const tags = (repoInfo.tags ?? []).join("|");
  const klass = classifyRepo(repo, pipeline, tags);
  const file = pickFile(profile, siblings);
  if (!file) return null;
  const rel = relFromRepoAndFile(repo, file);
  const fit = await discoveryFit(profile, repo, klass, file);
  if (!filterMatches(filter, klass, repo, fit)) return null;

  const bytes = await estimatedBytes(repo, file, klass);
  const info = await fetchModelInfo(repo, resolved, env);
  const mmproj = info ? mmprojFileForRepo(info) : null;

  return {
    fit,
    fitScore: fitScore(fit),
    class: klass,
    catalogStatus: curatedStatusForRepoFile(repo, file),
    repo,
    file,
    rel,
    quant: quantFromRel(rel),
    downloads: repoInfo.downloads ?? 0,
    likes: repoInfo.likes ?? 0,
    updated: repoInfo.lastModified ?? "",
    pipeline: pipeline || "n/a",
    estimatedSize: humanSize(bytes),
    visionStatus: resolveVisionStatus(klass, mmproj),
  };
}

/**
 * Fit for a catalog row that declares `memory.residentGiB` (#515).
 * Declared memory is the true resident footprint, so it wins over every
 * quant-name heuristic: no override that would improve the size-tier fit
 * (Q4_K_M → 'good'/'excellent' and similar) is applied. Only the
 * family-wide "poor" ceilings for macbook-pro-48g and large-128g
 * (671b/405b, plus 123b/120b on 48g) still apply, because they encode a
 * hardware limit rather than a quant guess. On mac-mini-16g and balanced
 * the size tier is used as-is: the v3|v4 and 70b+ clamps from
 * `applyRepoQuantOverrides` are deliberately dropped there, since the
 * declared size tier already rates such models poor on those profiles.
 */
function applyDeclaredFit(
  base: DiscoveryFit,
  profile: MachineProfile,
  repoL: string,
): DiscoveryFit {
  switch (tuningProfile(profile)) {
    case "macbook-pro-48g":
      return /671b|405b|123b|120b/.test(repoL) ? "poor" : base;
    case "large-128g":
      return /671b|405b/.test(repoL) ? "poor" : base;
    case "mac-mini-16g":
    case "balanced":
      return base;
  }
}

/**
 * Run a full discovery pass: fetch the feed, classify + pick + fit for
 * each repo, filter, and return the rows sorted the same way the shell
 * does (fit_score desc, downloads desc, repo asc). Consumers (CLI,
 * Electron tRPC) format the rows how they wish.
 */
export async function discover(
  opts: DiscoverOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<DiscoveryResult | null> {
  const resolved = resolveEnv(env);
  const filter = opts.filter ?? "other";
  const profile = profileForDiscovery(filter, opts.requestedProfile, env);
  const author = opts.author ?? resolved.LOCAL_AI_DISCOVERY_AUTHOR;
  const parsedLimit = Number.parseInt(resolved.LOCAL_AI_DISCOVERY_LIMIT, 10);
  const limit = opts.limit ?? (Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 24);
  const search = opts.search ?? resolved.LOCAL_AI_DISCOVERY_SEARCH;

  const feed = await fetchDiscoveryFeed({ author, limit, search }, resolved, env);
  if (!feed) return null;

  const rows: DiscoveryRow[] = [];
  for (const repoInfo of feed) {
    const row = await buildDiscoveryRow(repoInfo, filter, profile, resolved, env);
    if (row !== null) rows.push(row);
  }

  rows.sort((a, b) => {
    if (b.fitScore !== a.fitScore) return b.fitScore - a.fitScore;
    if (b.downloads !== a.downloads) return b.downloads - a.downloads;
    return a.repo.localeCompare(b.repo);
  });

  return { filter, profile, author, limit, rows };
}
