import { validatePatchHeaders } from "./patch-headers.js";
import { isConfinedPatchPath } from "./patch-path.js";
import {
  type DependencyInputs,
  isRecord,
  PrepareInputError,
  type ValidatedInputs,
} from "./types.js";

export interface PatchLimits {
  readonly patchFileBytes: number;
  readonly patchTotalBytes: number;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function isPatchMap(value: unknown): value is Record<string, unknown> | undefined {
  return value === undefined || isRecord(value);
}

export function readPatchMap(
  value: unknown,
  registryKeys: ReadonlySet<string>,
): Map<string, string> {
  if (!isPatchMap(value)) throw new PrepareInputError("Invalid patched dependencies map");
  const result = new Map<string, string>();
  for (const [key, path] of Object.entries(value ?? {})) {
    if (!registryKeys.has(key))
      throw new PrepareInputError("Patch key does not name a registry package");
    if (typeof path !== "string" || !path.endsWith(".patch") || !isConfinedPatchPath(path))
      throw new PrepareInputError("Invalid patch path");
    result.set(key, path);
  }
  return result;
}

function validatePatchFile(raw: Uint8Array): void {
  let text: string;
  try {
    text = decoder.decode(raw);
  } catch {
    throw new PrepareInputError("Invalid patch UTF-8");
  }
  validatePatchHeaders(text);
}

function readPatchFiles(
  patches: DependencyInputs["patches"],
  wanted: ReadonlySet<string>,
  limits: PatchLimits,
): ReadonlyMap<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let total = 0;
  for (const { path, bytes } of patches) {
    if (!wanted.has(path) || files.has(path)) throw new PrepareInputError("Unexpected patch file");
    if (bytes.byteLength > limits.patchFileBytes)
      throw new PrepareInputError("Patch file exceeds size limit");
    total += bytes.byteLength;
    if (total > limits.patchTotalBytes)
      throw new PrepareInputError("Patch files exceed total size limit");
    files.set(path, new Uint8Array(bytes));
  }
  for (const bytes of files.values()) validatePatchFile(bytes);
  return files;
}

export function validatePatches(
  root: ReadonlyMap<string, string>,
  lock: ReadonlyMap<string, string>,
  patches: DependencyInputs["patches"],
  limits: PatchLimits,
): ValidatedInputs["patches"] {
  const entries = [...root];
  if (root.size !== lock.size || entries.some(([key, path]) => lock.get(key) !== path))
    throw new PrepareInputError("Manifest and lockfile patch maps do not match");
  const files = readPatchFiles(patches, new Set(root.values()), limits);
  return entries.map(([key, path]) => {
    const bytes = files.get(path);
    if (bytes === undefined) throw new PrepareInputError("Patch file is missing");
    return { key, path, bytes };
  });
}
