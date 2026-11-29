import { catalog, env } from "@llamactl/core";
import { defaultResidencyStorePath, exclusiveGroupLaunchRefusal } from "@llamactl/remote";
import { isAbsolute, relative, resolve } from "node:path";

import type { ModelSpec } from "./types.js";

/**
 * #517: the pre-spawn exclusive-group gate shared by the eval matrix runner and
 * `llamactl eval perf --launch`. The residency group comes from the catalog row
 * of `ggufPath` under the resolved `LLAMA_CPP_MODELS` (the variable when set and
 * non-empty, else the test-profile default, else `$LLAMA_CPP_ROOT/models` /
 * `$DEV_STORAGE/ai-models/llama.cpp/models`), so a boot launched without the
 * variable exported still maps its gguf to a catalog rel. When the gguf is not
 * a catalogued rel under that root, the row whose `rel` is `name` is the
 * fallback. The local residency store is read read-only.
 */
export function launchGateRefusal(name: string, ggufPath: string): string | null {
  const rel = relative(resolve(env.resolveEnv().LLAMA_CPP_MODELS), resolve(ggufPath));
  let matchedRel: string | null = null;
  let row: ReturnType<typeof catalog.findByRel> = null;

  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
    const found = catalog.findByRel(rel);
    if (found !== null) {
      matchedRel = rel;
      row = found;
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
