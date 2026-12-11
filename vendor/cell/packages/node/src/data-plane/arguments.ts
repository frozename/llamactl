import {
  GcRequestSchema,
  HelloRequestSchema,
  MAX_TRANSFER_BYTES,
  parseExecWireArgs,
  parseSyncApplyWireArgs,
  parseSyncPlanWireArgs,
  PrepareRequestSchema,
  type ProbeRequest,
  ProbeRequestSchema,
  type RequestHeader,
} from "@cell/contract";
import { type ArchiveEntry, SyncQuota, SyncReject, TarArchiveReader } from "@cell/executor";

import type { DataPlaneExecRequest, DataPlaneLease, DataPlaneStructuredRequest } from "./types.js";

import { ReadDeadlineExceeded, type RequestPipe, uniqueJsonKeys } from "./wire.js";

type SyncApply = Extract<DataPlaneStructuredRequest, { verb: "sync-apply" }>;
export type ParsedArgs =
  | { verb: "hello" | "version" | "gc" }
  | { verb: "probe"; args: ProbeRequest["args"] }
  | { verb: "sync-plan"; args: { manifest: unknown[] } }
  | Extract<DataPlaneStructuredRequest, { verb: "prepare" }>
  | DataPlaneExecRequest
  | { verb: "sync-apply"; args: SyncApply["args"]; entries: readonly ArchiveEntry[] | undefined };

type Failure = "reject" | "quota";
const maxInlineBytes = 1024 * 1024;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function inlineLength(value: string): number | undefined {
  const padding = value.endsWith("==") ? 2 : Number(value.endsWith("="));
  if (value.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(value.slice(0, value.length - padding)))
    return undefined;
  if (padding !== 0) {
    const last = base64Alphabet.indexOf(value.at(-padding - 1) ?? "");
    if (last % (padding === 2 ? 16 : 4) !== 0) return undefined;
  }
  return (value.length / 4) * 3 - padding;
}

function execArgs(
  verb: "exec" | "run",
  input: unknown,
  lease: DataPlaneLease,
): DataPlaneExecRequest | Failure {
  const parsed = parseExecWireArgs(input);
  if (parsed === undefined) return "reject";
  const { stdin, ...args } = parsed;
  const bytes = stdin === null ? 0 : inlineLength(stdin);
  if (bytes === undefined) return "reject";
  if (
    bytes > maxInlineBytes ||
    args.timeoutS > lease.limits.timeoutS ||
    args.outputMaxBytes > lease.limits.outputMaxBytes
  ) {
    return "quota";
  }
  return {
    verb,
    args: { ...args, stdin: stdin === null ? null : Uint8Array.from(Buffer.from(stdin, "base64")) },
  };
}

function transferLimit(lease: DataPlaneLease): number {
  return Math.min(MAX_TRANSFER_BYTES, lease.transferMaxBytes ?? MAX_TRANSFER_BYTES);
}

export function exceedsCurrentLimits(args: ParsedArgs, lease: DataPlaneLease): boolean {
  switch (args.verb) {
    case "exec":
    case "run":
      return (
        args.args.timeoutS > lease.limits.timeoutS ||
        args.args.outputMaxBytes > lease.limits.outputMaxBytes
      );
    case "sync-plan":
      return manifestBytes(args.args.manifest) > transferLimit(lease);
    case "sync-apply":
      return args.args.bytes > transferLimit(lease);
    case "gc":
    case "hello":
    case "version":
    case "prepare":
    case "probe":
      return false;
  }
}

function manifestBytes(entries: readonly unknown[]): number {
  let total = 0;
  for (const entry of entries) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      "type" in entry &&
      entry.type === "file" &&
      "size" in entry &&
      typeof entry.size === "number" &&
      Number.isSafeInteger(entry.size) &&
      entry.size >= 0
    ) {
      total += entry.size;
    }
  }
  return total;
}

function syncArgs(
  verb: "sync-plan" | "sync-apply",
  args: unknown,
  lease: DataPlaneLease,
): ParsedArgs | Failure {
  if (verb === "sync-plan") {
    const parsed = parseSyncPlanWireArgs(args);
    if (parsed === undefined) return "reject";
    return manifestBytes(parsed.manifest) > transferLimit(lease) ? "quota" : { verb, args: parsed };
  }
  const parsed = parseSyncApplyWireArgs(args);
  if (parsed === undefined) return "reject";
  return parsed.bytes > transferLimit(lease) ? "quota" : { verb, args: parsed, entries: undefined };
}

function parse(header: RequestHeader, lease: DataPlaneLease): ParsedArgs | Failure {
  const { verb, args } = header;
  switch (verb) {
    case "hello":
    case "version":
    case "gc":
      return (verb === "gc" ? GcRequestSchema : HelloRequestSchema).shape.args.safeParse(args)
        .success
        ? { verb }
        : "reject";
    case "probe": {
      const parsed = ProbeRequestSchema.shape.args.safeParse(args);
      return parsed.success ? { verb, args: parsed.data } : "reject";
    }
    case "sync-plan":
    case "sync-apply":
      return syncArgs(verb, args, lease);
    case "prepare": {
      const parsed = PrepareRequestSchema.shape.args.safeParse(args);
      return parsed.success ? { verb, args: parsed.data } : "reject";
    }
    case "exec":
    case "run":
      return execArgs(verb, args, lease);
    case "attach":
    case "fs":
    case "git-in":
    case "signal":
    case "sync-out":
      return "reject";
  }
}

async function* archiveSource(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  yield bytes;
}

async function inspectArchive(
  args: Extract<ParsedArgs, { verb: "sync-apply" }>,
  body: Uint8Array,
  lease: DataPlaneLease,
): Promise<ParsedArgs | Failure> {
  try {
    const { entries } = await new TarArchiveReader(archiveSource(body)).read();
    const expanded = entries.reduce((sum, entry) => sum + entry.size, 0);
    return expanded > transferLimit(lease) ? "quota" : { ...args, entries };
  } catch (error) {
    if (error instanceof SyncQuota) return "quota";
    // Archive policy runs after workspace admission, unlike byte framing and quota checks.
    if (error instanceof SyncReject) return args;
    throw error;
  }
}

export function validateArguments(
  json: string,
  header: RequestHeader,
  lease: DataPlaneLease,
): ParsedArgs | Failure {
  if (!uniqueJsonKeys(json, false)) return "reject";
  return parse(header, lease);
}

export async function validateBody(
  pipe: RequestPipe,
  args: ParsedArgs,
  lease: DataPlaneLease,
): Promise<ParsedArgs | Failure | "bodyTimeout"> {
  let body: Uint8Array | undefined;
  try {
    body = await pipe.body(args.verb === "sync-apply" ? args.args.bytes : 0);
  } catch (error) {
    return error instanceof ReadDeadlineExceeded ? "bodyTimeout" : "reject";
  }
  if (body === undefined) return "reject";
  return args.verb === "sync-apply" ? await inspectArchive(args, body, lease) : args;
}
