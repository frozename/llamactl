import type { bench } from "@llamactl/core";

import { catalog, env } from "@llamactl/core";
import { RESIDENCY_GROUPS } from "@llamactl/core/residency/lifecycle";
import { defaultResidencyStorePath, exclusiveGroupLaunchRefusal } from "@llamactl/remote";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { ModelSpec } from "./types.js";

import { realpathSync } from "../safe-fs.js";

/**
 * #517: true when `r`, a `path.relative(root, x)` result, names an entry beneath
 * `root`: not the root itself, not `..` or a `../` prefix, and not absolute. A
 * top-level entry whose name merely starts with `..` (`..cache/x.gguf`) is beneath.
 */
function isBeneathRoot(r: string): boolean {
  return r !== "" && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
}

/**
 * #517: `ggufPath` relative to `root` with symlinks resolved on both sides, or
 * null when either path does not resolve or the resolved gguf is not beneath
 * the resolved root. Never throws: a missing root or gguf is a miss, not an error.
 */
function realRelUnder(root: string, ggufPath: string): string | null {
  try {
    const realRoot = realpathSync(resolve(root));
    const realGguf = realpathSync(resolve(ggufPath));
    const r = relative(realRoot, realGguf);
    return isBeneathRoot(r) ? r : null;
  } catch {
    return null;
  }
}

/**
 * #517: real rel of a catalog-rel `name` under `root` — the same `join(root, name)`
 * rule as `evalSandboxLaunchRealRel` in packages/cli/src/commands/eval.ts (#517),
 * or null when either side fails to resolve or the real path escapes the real root.
 */
function nameRealRel(root: string, name: string): string | null {
  return realRelUnder(root, join(root, name));
}

/**
 * #517: canonical spelling of a catalog-rel `name` under `root` — the same lexical rule
 * as `evalSandboxLaunchRel` (#1087) and `benchLaunchGateRel` (#1116): `./`, `//` and
 * interior `..` spellings that stay inside the root collapse to the canonical rel, a
 * spelling that escapes the root keeps its raw form. Deliberately lexical with no
 * realpath; the realpath of the name is tried last, after both lexical spellings miss,
 * so a real path escaping the real root or a dangling symlink stays unmapped.
 */
function nameGateRel(root: string, name: string): string {
  const canon = relative(resolve(root), resolve(join(root, name)));
  return isBeneathRoot(canon) ? canon : name;
}

/**
 * #517: the pre-spawn exclusive-group gate shared by the eval matrix runner and
 * `llamactl eval perf --launch`. The residency group comes from the catalog row
 * of `ggufPath` under the resolved `LLAMA_CPP_MODELS` (the variable when set and
 * non-empty, else the test-profile default, else `$LLAMA_CPP_ROOT/models` /
 * `$DEV_STORAGE/ai-models/llama.cpp/models`), so a boot launched without the
 * variable exported still maps its gguf to a catalog rel. The gguf is matched
 * lexically under that root first, and then by real path, with symlinks resolved
 * on both sides; a rel whose subdirectory is symlinked off the root is matched
 * only by the lexical spelling. When neither match finds a catalogued rel, `name`
 * is the fallback, tried in order: its canonical spelling under the models root,
 * its raw spelling (so a raw custom row, even a group-less one, still decides), and
 * finally its real path under the real models root, so a name that only resolves
 * through a symlink matches like the gguf realpath branch while a real path escaping
 * the root or a dangling symlink stays unmapped (#517). A managed boot passes a
 * lease to hold the group until process exit.
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- #517: the lookup order stays inline because the #521 eval perf launch-load doc test pins this body
export function launchGateRefusal(
  name: string,
  ggufPath: string,
  lease?: bench.BenchLease,
): string | null {
  const rel = relative(resolve(env.resolveEnv().LLAMA_CPP_MODELS), resolve(ggufPath));
  let matchedRel: string | null = null;
  let row: ReturnType<typeof catalog.findByRel> = null;

  const lexical = isBeneathRoot(rel) ? catalog.findByRel(rel) : null;
  if (lexical !== null) {
    matchedRel = rel;
    row = lexical;
  }
  if (row === null) {
    const realRel = realRelUnder(env.resolveEnv().LLAMA_CPP_MODELS, ggufPath);
    const realRow = realRel === null ? null : catalog.findByRel(realRel);
    if (realRow !== null) {
      matchedRel = realRel;
      row = realRow;
    }
  }
  if (row === null) {
    const nameRel = nameGateRel(env.resolveEnv().LLAMA_CPP_MODELS, name);
    const nameRow = nameRel === name ? null : catalog.findByRel(nameRel);
    if (nameRow !== null) {
      matchedRel = nameRel;
      row = nameRow;
    }
  }
  row ??= catalog.findByRel(name);
  if (row === null) {
    const nameReal = nameRealRel(env.resolveEnv().LLAMA_CPP_MODELS, name);
    const nameRealRow = nameReal === null ? null : catalog.findByRel(nameReal);
    if (nameRealRow !== null) {
      matchedRel = nameReal;
      row = nameRealRow;
    }
  }

  return exclusiveGroupLaunchRefusal(
    {
      id: matchedRel ?? name,
      group: row?.residencyGroup,
      storePath: defaultResidencyStorePath(),
    },
    lease,
  );
}

/**
 * #517: a managed boot
 * runs `launchGateRefusal` on its `gguf_path` with `ModelSpec.name` as the
 * catalog-rel fallback before it spawns.
 */
export function matrixLaunchRefusal(model: ModelSpec, lease?: bench.BenchLease): string | null {
  return launchGateRefusal(model.name, model.gguf_path, lease);
}

/**
 * #517: the catalog row behind a launch, resolved in exactly the order
 * `launchGateRefusal` resolves it — the gguf's lexical rel under the models root,
 * then its realpath rel, then `name` canonicalized under the root, then `name`
 * raw, then `name`'s real path under the real models root. Duplicated rather than
 * shared because `launchGateRefusal`'s body is pinned byte-for-byte by the #521
 * eval perf launch-load doc test.
 */
function launchCatalogRow(name: string, ggufPath: string): ReturnType<typeof catalog.findByRel> {
  const root = env.resolveEnv().LLAMA_CPP_MODELS;
  const lexical = relative(resolve(root), resolve(ggufPath));
  let row: ReturnType<typeof catalog.findByRel> = isBeneathRoot(lexical)
    ? catalog.findByRel(lexical)
    : null;
  if (row === null) {
    const realRel = realRelUnder(root, ggufPath);
    row = realRel === null ? null : catalog.findByRel(realRel);
  }
  if (row === null) {
    const nameRel = nameGateRel(root, name);
    row = nameRel === name ? null : catalog.findByRel(nameRel);
  }
  row ??= catalog.findByRel(name);
  if (row === null) {
    const nameReal = nameRealRel(root, name);
    row = nameReal === null ? null : catalog.findByRel(nameReal);
  }
  return row;
}

/**
 * #517: the declared-exclusive residency group of a matrix `ModelSpec` — its
 * catalog row's `residencyGroup` only when that group is declared
 * `exclusive: true` in RESIDENCY_GROUPS, else null (no row, no group, and an
 * undeclared or non-exclusive group all yield null). Unlike `launchGateRefusal`
 * this never reads the residency store: it answers what the model *declares*, so
 * the matrix runner can hold a judge out of the group its own sandboxed engine
 * occupies without a `residency_states` row to look at.
 */
export function matrixExclusiveGroup(model: ModelSpec): string | null {
  const group = launchCatalogRow(model.name, model.gguf_path)?.residencyGroup;
  if (group === undefined) {
    return null;
  }
  return RESIDENCY_GROUPS.some((declared) => declared.name === group && declared.exclusive)
    ? group
    : null;
}
