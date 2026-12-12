import { type DeferReason, DeferReasonSchema } from "./schemas/index.js";
import { hasCliPrefix } from "./schemas/text.js";

const BUN_COMMANDS = new Set(
  "a add audit auth build bun c check ci cloud completions config create dedupe deploy discord exec fuzzilli getcompletes help i info init install link list login logout outdated patch patch-commit pm prune publish r remove repl rm run test uninstall unlink up update upgrade use whoami why x".split(
    " ",
  ),
);

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || (path.startsWith("/") ? "/" : "");
}

export function formatTimeoutMarker(argv: readonly [string, ...string[]], seconds: number): string {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new RangeError("Timeout seconds must be a positive safe integer");
  }
  let token = basename(argv[0]);
  const next = argv[1];
  if (
    (token === "bun" || token === "bunx") &&
    next !== undefined &&
    next.length > 0 &&
    !next.startsWith("-") &&
    !BUN_COMMANDS.has(next)
  ) {
    token = basename(next);
  }
  return `sandbox-exec: ${encodeToken(token)} timed out after ${String(seconds)}s`;
}

function encodeToken(token: string): string {
  return JSON.stringify(token)
    .slice(1, -1)
    .replaceAll(
      /[\u007f-\u009f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}

export function neutralizeChildLine(line: string): string {
  return hasCliPrefix(line) ? ` ${line}` : line;
}

export function formatDeferMarker(reason: DeferReason): string {
  return `llamactl sandbox: DEFER ${DeferReasonSchema.parse(reason)}`;
}

export type Marker = { kind: "defer"; reason: DeferReason } | { kind: "timeout" };

export function parseMarkers(
  stderr: string,
  rc: number,
): { marker: Marker | null; cacheHit: boolean | undefined } {
  let marker: Marker | null = null;
  let cacheHit: boolean | undefined;
  for (const line of stderr.split("\n")) {
    marker ??= parseResultMarker(line, rc);
    if (cacheHit === undefined) {
      const value = /^llamactl sandbox: CACHE_HIT ([01])\r?$/.exec(line)?.[1];
      if (value !== undefined) cacheHit = value === "1";
    }
    if (marker !== null && cacheHit !== undefined) break;
  }
  return { marker, cacheHit };
}

function parseResultMarker(line: string, rc: number): Marker | null {
  if (rc === 75) {
    const defer = /^llamactl sandbox: DEFER ([A-Za-z][A-Za-z0-9_]*)$/.exec(line);
    const reason = DeferReasonSchema.safeParse(defer?.[1]);
    if (reason.success) return { kind: "defer", reason: reason.data };
  }
  if (rc === 124 && isTimeoutLine(line)) return { kind: "timeout" };
  return null;
}

function isTimeoutLine(line: string): boolean {
  const match = /^sandbox-exec: (.+) timed out after ([1-9][0-9]*)s$/.exec(line);
  const token = match?.[1];
  if (token === undefined || !Number.isSafeInteger(Number(match?.[2]))) return false;
  try {
    const decoded: unknown = JSON.parse(`"${token}"`);
    return typeof decoded === "string" && encodeToken(decoded) === token;
  } catch {
    return false;
  }
}
