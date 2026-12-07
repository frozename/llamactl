import { createHash } from "node:crypto";
import { dirname } from "node:path";

import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
} from "../safe-fs.js";
import { defaultOpsChatAuditPath } from "./paths.js";

/**
 * Append-only JSONL audit sink for the Ops Chat module. Every
 * attempted + completed tool dispatch writes one line so operators
 * can retrace what the assistant + human collaborators ran, when,
 * and what came back.
 */

export interface OpsChatAuditEntry {
  ts: string;
  tool: string;
  dryRun: boolean;
  /** sha256 of the JSON-stringified arguments. */
  argumentsHash: string;
  ok: boolean;
  durationMs: number;
  /** When ok=false, the error code (from dispatch or Zod). */
  errorCode?: string;
  errorMessage?: string;
  sessionId?: string;
}

export function hashArguments(args: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(args ?? {}))
    .digest("hex")
    .slice(0, 16);
}

export function appendOpsChatAudit(
  entry: OpsChatAuditEntry,
  path: string = defaultOpsChatAuditPath(),
): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
}

// #367: the audit log is append-only and never rotated, so the tail reader reads a
// bounded window from the end of the file and never the whole file.
export const OPS_CHAT_AUDIT_TAIL_MAX_BYTES = 4 * 1024 * 1024;

/** Returns the tail window as utf8, or null when it holds no complete line. */
function readAuditTailWindow(fd: number): string | null {
  const size = fstatSync(fd).size;
  const start = Math.max(0, size - OPS_CHAT_AUDIT_TAIL_MAX_BYTES);
  // One extra leading byte shows whether the window begins on a line boundary.
  const readFrom = start > 0 ? start - 1 : 0;
  const want = size - readFrom;
  const buf = Buffer.alloc(want);
  let total = 0;
  while (total < want) {
    const bytesRead = readSync(fd, buf, total, want - total, readFrom + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (start === 0) return buf.subarray(0, total).toString("utf8");
  if (buf[0] === 0x0a) return buf.subarray(1, total).toString("utf8");
  const newlineIndex = buf.indexOf(0x0a);
  if (newlineIndex === -1) return null;
  return buf.subarray(newlineIndex + 1, total).toString("utf8");
}

export function readOpsChatAudit(opts: { limit?: number; path?: string } = {}): {
  entries: OpsChatAuditEntry[];
  path: string;
} {
  const path = opts.path ?? defaultOpsChatAuditPath();
  const limit = opts.limit ?? 100;
  if (!existsSync(path)) return { entries: [], path };
  const fd = openSync(path, "r");
  let body: string;
  try {
    const window = readAuditTailWindow(fd);
    if (window === null) return { entries: [], path };
    body = window;
  } finally {
    closeSync(fd);
  }
  const lines = body.split("\n").filter((l) => l.trim().length > 0);
  const tail = lines.slice(-limit).reverse();
  const entries: OpsChatAuditEntry[] = [];
  for (const l of tail) {
    try {
      entries.push(JSON.parse(l) as OpsChatAuditEntry);
    } catch {
      /* skip malformed line */
    }
  }
  return { entries, path };
}
