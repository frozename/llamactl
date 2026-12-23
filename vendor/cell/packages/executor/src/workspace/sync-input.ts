import {
  hasNoCredentialContent,
  type ManifestEntry,
  SyncPlanRequestSchema,
  type SyncPlanResponse,
} from "@cell/contract";
import { createHash } from "node:crypto";

import type { ArchiveEntry } from "./sync-types.js";

import { paxMilliseconds } from "./mtime.js";
import { SyncReject } from "./sync-errors.js";

export interface Plan {
  lease: string;
  generation: number;
  response: SyncPlanResponse;
  manifest: ManifestEntry[];
}

export function reject(): never {
  throw new SyncReject();
}

function validateEntry(entry: ArchiveEntry, planned: ManifestEntry): void {
  const sparse: unknown = entry.sparse;
  if (
    (entry.type !== "file" && entry.type !== "directory" && entry.type !== "symlink") ||
    entry.type !== planned.type ||
    sparse !== false ||
    typeof entry.mtime !== "string" ||
    !Number.isInteger(entry.mode) ||
    entry.mode < 0 ||
    (planned.type !== "symlink" && entry.mode > 0o777) ||
    entry.size !== planned.size ||
    (planned.type !== "symlink" && entry.mode !== planned.mode) ||
    !(entry.data instanceof Uint8Array) ||
    entry.data.length !== entry.size ||
    (planned.type === "symlink" && entry.link !== planned.link)
  ) {
    reject();
  }
  try {
    if (paxMilliseconds(entry.mtime) !== BigInt(planned.mtime)) reject();
  } catch {
    reject();
  }
  if (planned.type === "file") {
    const bytes = Buffer.from(entry.data);
    const content = bytes.toString("latin1");
    if (
      createHash("sha256").update(bytes).digest("hex") !== planned.sha256 ||
      !hasNoCredentialContent(content)
    )
      reject();
  }
}

export function validateArchive(plan: Plan, entries: readonly ArchiveEntry[], bytes: number): void {
  const { need } = plan.response;
  const manifest = new Map(plan.manifest.map((entry) => [entry.path, entry]));
  if (!Array.isArray(entries) || entries.length !== need.length) reject();
  for (const [index, value] of (entries as unknown[]).entries()) {
    if (
      typeof value !== "object" ||
      value === null ||
      !("path" in value) ||
      value.path !== need[index]
    )
      reject();
    const entry = value as ArchiveEntry;
    const expected = manifest.get(entry.path);
    if (expected === undefined) reject();
    validateEntry(entry, expected);
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0) reject();
}

const arrayIsArray = Array.isArray;
const ownKeys = Reflect.ownKeys;
const getPrototypeOf = Object.getPrototypeOf;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const defineProperty = Object.defineProperty;
const apply = Reflect.apply;
const ByteArray = Uint8Array;
const byteLengthDescriptor = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(ByteArray.prototype),
  "length",
);
const byteLength =
  byteLengthDescriptor === undefined
    ? undefined
    : (Reflect.get(byteLengthDescriptor, "get") as (this: Uint8Array) => number);

function dataDescriptor(value: object, key: string | symbol): PropertyDescriptor {
  const descriptor = getOwnPropertyDescriptor(value, key);
  if (typeof key !== "string" || descriptor === undefined || !("value" in descriptor)) reject();
  return descriptor;
}

function copyBytes(value: object): Uint8Array {
  if (byteLength === undefined) return reject();
  const length = apply(byteLength, value, []) as number;
  // Integer-indexed elements cannot be accessors; ignore all expando properties.
  const result = new ByteArray(length);
  for (let index = 0; index < length; index += 1) result[index] = (value as Uint8Array)[index] ?? 0;
  return result;
}

function copyObject(value: object, array: boolean): unknown {
  const result: unknown[] | Record<string, unknown> = array ? [] : {};
  for (const key of ownKeys(value)) {
    const descriptor = dataDescriptor(value, key);
    if (array && key === "length") continue;
    defineProperty(result, key, {
      value: copyInput(descriptor.value as unknown),
      enumerable: descriptor.enumerable === true,
      writable: true,
      configurable: true,
    });
  }
  if (array) (result as unknown[]).length = (value as unknown[]).length;
  return result;
}

function copyInput(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : reject();
  if (typeof value !== "object") return reject();
  const prototype: unknown = getPrototypeOf(value);
  if (prototype === ByteArray.prototype) return copyBytes(value);
  const array = arrayIsArray(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return reject();
  return copyObject(value, array);
}

function canonicalInput(value: unknown): unknown {
  try {
    return copyInput(value);
  } catch {
    return reject();
  }
}

export function manifestInput(value: unknown): unknown {
  const copy = canonicalInput(value);
  if (arrayIsArray(copy)) {
    for (const item of copy as unknown[]) {
      if (
        typeof item === "object" &&
        item !== null &&
        "type" in item &&
        item.type === "symlink" &&
        hasOwn(item, "mode")
      ) {
        const mode: unknown = Reflect.get(item, "mode");
        if (!Number.isInteger(mode) || typeof mode !== "number" || mode < 0 || mode > 0o777)
          reject();
        defineProperty(item, "mode", { value: 0 });
      }
    }
  }
  return copy;
}

export function validateDesiredManifest(value: unknown): ManifestEntry[] {
  const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest: manifestInput(value) });
  if (!parsed.success) return reject();
  return parsed.data.manifest;
}

export function canonicalArchive(value: unknown): { bytes: number; entries: ArchiveEntry[] } {
  const copy = canonicalInput(value);
  if (
    typeof copy !== "object" ||
    copy === null ||
    !("bytes" in copy) ||
    !("entries" in copy) ||
    !arrayIsArray(copy.entries)
  )
    reject();
  return { bytes: copy.bytes as number, entries: copy.entries as ArchiveEntry[] };
}
