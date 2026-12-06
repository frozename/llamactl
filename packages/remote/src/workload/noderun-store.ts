import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { atomicWriteFileSync } from "../atomic-write.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "../safe-fs.js";
import { type NodeRun, NodeRunSchema } from "./noderun-schema.js";
import { defaultWorkloadsDir } from "./store.js";

/**
 * NodeRun manifests share the ~/.llamactl/workloads/ directory with
 * ModelRun files. Kind discrimination happens at parse time: the
 * store reads every .yaml, inspects `kind`, returns only the kind
 * the caller asked for. Operators can mix both kinds in one directory
 * and apply them with a single `llamactl apply -f dir/`.
 */

export function defaultNodeRunsDir(env: NodeJS.ProcessEnv = process.env): string {
  return defaultWorkloadsDir(env);
}

export function parseNodeRun(raw: string): NodeRun {
  return NodeRunSchema.parse(parseYaml(raw));
}

export function nodeRunPath(name: string, dir: string = defaultNodeRunsDir()): string {
  return join(dir, `${name}.yaml`);
}

export function loadNodeRun(path: string): NodeRun {
  const raw = readFileSync(path, "utf8");
  return parseNodeRun(raw);
}

export function loadNodeRunByName(name: string, dir: string = defaultNodeRunsDir()): NodeRun {
  const path = nodeRunPath(name, dir);
  if (!existsSync(path)) {
    throw new Error(`NodeRun ${name} not found at ${path}`);
  }
  return loadNodeRun(path);
}

export function saveNodeRun(manifest: NodeRun, dir: string = defaultNodeRunsDir()): string {
  NodeRunSchema.parse(manifest);
  mkdirSync(dir, { recursive: true });
  const path = nodeRunPath(manifest.metadata.name, dir);
  atomicWriteFileSync(path, stringifyYaml(manifest));
  return path;
}

type NodeRunFile = {
  entry: string;
  manifest: NodeRun;
};

// The canonical file is the one nodeRunPath/saveNodeRun/loadNodeRunByName/
// deleteNodeRun address, so it always beats a duplicate-named copy; the
// code-unit `<` comparison (not localeCompare) keeps the fallback winner
// independent of readdir order.
function winsOver(candidate: NodeRunFile, current: NodeRunFile): boolean {
  const canonical = `${candidate.manifest.metadata.name}.yaml`;
  if (current.entry === canonical) return false;
  if (candidate.entry === canonical) return true;
  return candidate.entry < current.entry;
}

// Every valid NodeRun file in `dir`, in readdir order. Non-.yaml entries,
// non-NodeRun kinds and files that fail to read, parse or validate are skipped
// here; `listInvalidNodeRuns` is the report for what was skipped.
function validNodeRunFiles(
  dir: string,
  readEntries: (dir: string) => readonly string[] = readdirSync,
): NodeRunFile[] {
  const files: NodeRunFile[] = [];
  for (const entry of readEntries(dir)) {
    if (!entry.endsWith(".yaml")) continue;
    const path = join(dir, entry);
    try {
      const raw = readFileSync(path, "utf8");
      const parsed = parseYaml(raw) as { kind?: string } | null;
      if (parsed?.kind !== "NodeRun") continue;
      files.push({ entry, manifest: NodeRunSchema.parse(parsed) });
    } catch {
      // Skip malformed / wrong-kind files silently — `apply`-time
      // validation surfaces real errors there; see `listInvalidNodeRuns`
      // for a report of what was skipped.
    }
  }
  return files;
}

function nodeRunWinners(files: readonly NodeRunFile[]): Map<string, NodeRunFile> {
  const winners = new Map<string, NodeRunFile>();
  for (const candidate of files) {
    const current = winners.get(candidate.manifest.metadata.name);
    if (current === undefined || winsOver(candidate, current)) {
      winners.set(candidate.manifest.metadata.name, candidate);
    }
  }
  return winners;
}

// Code-unit order (`<`), the same comparison winsOver uses, so the report is
// independent of locale and readdir order.
function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Lists the NodeRun manifests in `dir`, one per metadata.name (Part of #519).
 * The residency knobs and the node budget are keyed by metadata.name, so a
 * duplicate-named file is shadowed by the canonical `<name>.yaml` (or,
 * when that is absent, by the lowest file name) and the reconciler therefore
 * never saves a shadowed copy over the canonical file. `listShadowedNodeRuns`
 * reports the duplicates this function leaves out.
 */
export function listNodeRuns(dir: string = defaultNodeRunsDir()): NodeRun[] {
  if (!existsSync(dir)) return [];
  const out: NodeRun[] = [];
  for (const file of nodeRunWinners(validNodeRunFiles(dir)).values()) out.push(file.manifest);
  out.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
  return out;
}

export interface ShadowedNodeRunFile {
  file: string;
  name: string;
  shadowedBy: string;
}

export interface ListShadowedNodeRunsDeps {
  /** Lists the entry names in `dir`. Defaults to readdirSync; a test seam so the
   *  code-unit sort is exercised against an unsorted directory order. */
  readEntries?: (dir: string) => readonly string[];
}

/**
 * Lists every valid NodeRun file that is not the winner for its metadata.name
 * (Part of #519), sorted by file name in code-unit order. The winner is the
 * canonical `<name>.yaml`, or the lowest file name when that is absent — the
 * same selection `listNodeRuns` makes — so these files carry knobs that nothing
 * ever reads. Files that fail validation are left to `listInvalidNodeRuns`.
 */
export function listShadowedNodeRuns(
  dir: string = defaultNodeRunsDir(),
  deps: ListShadowedNodeRunsDeps = {},
): ShadowedNodeRunFile[] {
  if (!existsSync(dir)) return [];
  const files = validNodeRunFiles(dir, deps.readEntries);
  const winners = nodeRunWinners(files);
  const out: ShadowedNodeRunFile[] = [];
  for (const file of files) {
    const name = file.manifest.metadata.name;
    const winner = winners.get(name);
    if (winner === undefined || winner.entry === file.entry) continue;
    out.push({ file: file.entry, name, shadowedBy: winner.entry });
  }
  out.sort((a, b) => byCodeUnit(a.file, b.file));
  return out;
}

/** The operator-facing remedy for a shadowed NodeRun file (Part of #519). */
export function shadowedNodeRunWarning(s: ShadowedNodeRunFile): string {
  return `NodeRun file '${s.file}' sets metadata.name '${s.name}', which '${s.shadowedBy}' already provides: admission, the residency planner, ranking and the controller read one NodeRun per metadata.name, so this file's spec.budget, spec.residency and spec.infra are ignored; merge it into '${s.shadowedBy}' and delete it`;
}

/** Part of #519 */
export function invalidNodeRunWarning(entry: InvalidNodeRunFile): string {
  return `NodeRun file '${entry.file}' (metadata.name '${entry.name ?? "?"}', spec.node '${entry.node ?? "?"}') failed validation: ${entry.error}. Its declared budget and residency policy are unavailable. Fix the file and re-apply it with llamactl apply -f`;
}

/**
 * Returns the NodeRun whose metadata.name matches `name` (Part of #519).
 * This is the by-name selection the residency knobs (router nodeRunResidency /
 * nodeRunBudgetGiB, residencyStatus), node budget (nodeBudget), reconciler,
 * CLI (nodeRunResidencyLookup, createResidencyRankingSource), and
 * describe-noderun consumers all use.
 *
 * Returns the canonical <name>.yaml when it is valid; otherwise the
 * lowest-named valid file with that metadata.name.  A file whose stem
 * matches but whose metadata.name differs never matches.  Invalid files
 * are skipped.
 */
export function findNodeRun(name: string, dir: string = defaultNodeRunsDir()): NodeRun | null {
  return listNodeRuns(dir).find((run) => run.metadata.name === name) ?? null;
}

export function deleteNodeRun(name: string, dir: string = defaultNodeRunsDir()): boolean {
  const path = nodeRunPath(name, dir);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export interface InvalidNodeRunFile {
  file: string;
  name: string | null;
  node: string | null;
  error: string;
}

// Narrow view of an unvalidated manifest: only the fields the report needs to
// attribute a failure. Keeps the reads off an index signature (strict gate).
type NodeRunFileHeader = {
  kind?: unknown;
  metadata?: { name?: unknown } | null;
  spec?: { node?: unknown } | null;
};

function invalidEntryFor(entry: string, parsed: unknown): InvalidNodeRunFile | null {
  const header = parsed as NodeRunFileHeader | null;
  if (header?.kind !== "NodeRun") return null;
  const result = NodeRunSchema.safeParse(parsed);
  if (result.success) return null;
  const issues = result.error.issues;
  const error = issues
    .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
    .join("; ");
  return {
    file: entry,
    name: typeof header.metadata?.name === "string" ? header.metadata.name : null,
    node: typeof header.spec?.node === "string" ? header.spec.node : null,
    error,
  };
}

export function listInvalidNodeRuns(dir: string = defaultNodeRunsDir()): InvalidNodeRunFile[] {
  if (!existsSync(dir)) return [];
  const out: InvalidNodeRunFile[] = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".yaml")) continue;
    const path = join(dir, entry);
    try {
      const raw = readFileSync(path, "utf8");
      const parsed = parseYaml(raw) as NodeRunFileHeader | null;
      const item = invalidEntryFor(entry, parsed);
      if (item !== null) out.push(item);
    } catch {
      // Skip files that fail to read or parse as YAML.
    }
  }
  out.sort((a, b) => a.file.localeCompare(b.file, "en"));
  return out;
}
