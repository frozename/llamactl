import { basename } from "node:path";

import type { EngineName } from "./types.js";

const SERVED_ID_FLAGS: ReadonlySet<string> = new Set(["--alias", "-a", "--served-model-name"]);

// llama.cpp folds `_` into `-` in long option names (see llamacppModelSourceFlag),
// so --served_model_name names the same flag. Returns the inline value, "" for
// `--flag=`, or null for the separate-token form; undefined when not a served-id flag.
function servedIdFlagInlineValue(token: string): string | null | undefined {
  const eq = token.indexOf("=");
  const raw = eq === -1 ? token : token.slice(0, eq);
  const name = raw.startsWith("--") ? raw.replaceAll("_", "-") : raw;
  if (!SERVED_ID_FLAGS.has(name)) return undefined;
  return eq === -1 ? null : token.slice(eq + 1);
}

/**
 * Values of the llama.cpp-family flags that rename a served model. Gufo is
 * launched through the llamacpp adapter's fork shim, so its repeatable
 * --served-model-name is read beside llama.cpp's --alias/-a here rather than
 * in a separate engine path. An empty value, a missing value, or a next token
 * that is itself a flag declares no id: routing an id such as "--ctx-size" is
 * never what the manifest meant. A taken value never starts with `-`, so the
 * scan cannot read it back as a flag.
 */
export function servedModelFlagValuesFromExtraArgs(extraArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (const [index, token] of extraArgs.entries()) {
    const inline = servedIdFlagInlineValue(token);
    if (inline === undefined) continue;
    if (inline !== null) {
      if (inline !== "") out.push(inline);
      continue;
    }
    const next = extraArgs[index + 1];
    if (next !== undefined && next !== "" && !next.startsWith("-")) out.push(next);
  }
  return out;
}

/**
 * Every exact id a ModelHost declares routable: the hosted rel, its basename,
 * and for the llama.cpp family every served-name override. Order is stable
 * because the state sidecar and the declared catalog must agree byte-for-byte.
 */
export function modelHostServedModelIds(spec: {
  engine: EngineName;
  hostedModels: readonly { rel: string }[];
  extraArgs: readonly string[];
}): string[] {
  const first = spec.hostedModels[0];
  if (first === undefined) return [];
  const ids = [first.rel, basename(first.rel)];
  if (spec.engine === "llamacpp") {
    ids.push(...servedModelFlagValuesFromExtraArgs(spec.extraArgs));
  }
  return [...new Set(ids)];
}
