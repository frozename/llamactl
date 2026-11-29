import { catalog, env } from "@llamactl/core";
import { defaultResidencyStorePath, exclusiveGroupLaunchRefusal } from "@llamactl/remote";
import { isAbsolute, relative, resolve } from "node:path";

import type { ModelSpec } from "./types.js";

/**
 * #517: the models root is the resolved `LLAMA_CPP_MODELS` (the variable when
 * set and non-empty, else the test-profile default, else `$LLAMA_CPP_ROOT/models`
 * / `$DEV_STORAGE/ai-models/llama.cpp/models`), so a matrix boot launched
 * without the variable exported still maps its `gguf_path` to a catalog rel. A
 * throw from resolution means no root, which keeps the name-only fallback.
 */
function matrixModelsDir(): string | undefined {
  try {
    return env.resolveEnv().LLAMA_CPP_MODELS;
  } catch {
    return undefined;
  }
}

/**
 * #517: the matrix runner records no `residency_states` row, so a managed boot
 * reads the local residency store read-only before it spawns. The residency
 * group comes from the catalog row of the model's `gguf_path` under the
 * resolved `LLAMA_CPP_MODELS`, falling back to the row whose `rel` is the model
 * name — the same resolution `llamactl eval perf --launch` uses.
 */
export function matrixLaunchRefusal(model: ModelSpec): string | null {
  const modelsDir = matrixModelsDir();
  let matchedRel: string | null = null;
  let row: ReturnType<typeof catalog.findByRel> = null;

  if (modelsDir !== undefined) {
    const rel = relative(resolve(modelsDir), resolve(model.gguf_path));
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
      const found = catalog.findByRel(rel);
      if (found !== null) {
        matchedRel = rel;
        row = found;
      }
    }
  }
  row ??= catalog.findByRel(model.name);

  return exclusiveGroupLaunchRefusal({
    id: matchedRel ?? model.name,
    group: row?.residencyGroup,
    storePath: defaultResidencyStorePath(),
  });
}
