import { catalog, env } from "@llamactl/core";
import { defaultResidencyStorePath, exclusiveGroupLaunchRefusal } from "@llamactl/remote";
import { isAbsolute, relative, resolve, sep } from "node:path";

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
 * #517: the pre-spawn exclusive-group gate shared by the eval matrix runner and
 * `llamactl eval perf --launch`. The residency group comes from the catalog row
 * of `ggufPath` under the resolved `LLAMA_CPP_MODELS` (the variable when set and
 * non-empty, else the test-profile default, else `$LLAMA_CPP_ROOT/models` /
 * `$DEV_STORAGE/ai-models/llama.cpp/models`), so a boot launched without the
 * variable exported still maps its gguf to a catalog rel. The gguf is matched
 * lexically under that root first, and then by real path, with symlinks resolved
 * on both sides; a rel whose subdirectory is symlinked off the root is matched
 * only by the lexical spelling. When neither match finds a catalogued rel, the row
 * whose `rel` is `name` is the fallback. The local residency store is read
 * read-only.
 */
export function launchGateRefusal(name: string, ggufPath: string): string | null {
  const rel = relative(resolve(env.resolveEnv().LLAMA_CPP_MODELS), resolve(ggufPath));
  let matchedRel: string | null = null;
  let row: ReturnType<typeof catalog.findByRel> = null;

  if (isBeneathRoot(rel)) {
    const found = catalog.findByRel(rel);
    if (found !== null) {
      matchedRel = rel;
      row = found;
    }
  }
  if (row === null) {
    const realRel = realRelUnder(env.resolveEnv().LLAMA_CPP_MODELS, ggufPath);
    const realRow = realRel === null ? null : catalog.findByRel(realRel);
    if (realRow !== null) {
      matchedRel = realRel;
      row = realRow;
    }
  }
  row ??= catalog.findByRel(name);

  return exclusiveGroupLaunchRefusal({
    id: matchedRel ?? name,
    group: row?.residencyGroup,
    storePath: defaultResidencyStorePath(),
  });
}

/**
 * #517: the matrix runner records no `residency_states` row, so a managed boot
 * runs `launchGateRefusal` on its `gguf_path` with `ModelSpec.name` as the
 * catalog-rel fallback before it spawns.
 */
export function matrixLaunchRefusal(model: ModelSpec): string | null {
  return launchGateRefusal(model.name, model.gguf_path);
}
