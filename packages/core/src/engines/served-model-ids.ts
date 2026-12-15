import { basename } from "node:path";

import type { EngineName } from "./types.js";

const SERVED_ID_FLAG = /^(?:--alias|-a|--served-model-name)(?:=(.*))?$/;

/**
 * Values of the llama.cpp-family flags that rename a served model. Gufo is
 * launched through the llamacpp adapter's fork shim, so its repeatable
 * --served-model-name is read beside llama.cpp's --alias/-a here rather than
 * in a separate engine path.
 */
export function servedModelFlagValuesFromExtraArgs(extraArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (const [index, token] of extraArgs.entries()) {
    const match = SERVED_ID_FLAG.exec(token);
    if (match === null) continue;
    const value = match[1] ?? extraArgs[index + 1];
    if (value !== undefined && value !== "") out.push(value);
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
