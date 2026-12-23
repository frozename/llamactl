import { decodeDataPlaneError, type ExecRequest, formatTimeoutMarker } from "@cell/contract";

import { DeferError, type RunClientDependencies } from "./client-api.js";
import { wireText } from "./client-state.js";
import { maxLineBytes } from "./client-stream.js";
import { isNodeTimeout } from "./exit.js";
import { decodeWireJson } from "./json.js";

const outputLimit = "@@SANDBOX-OUTPUT-LIMIT@@";
const childText = new TextDecoder("utf-8", { ignoreBOM: true });

export type SshReply = {
  readonly rc: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly sent: boolean;
};

function unescapeChild(line: string): string {
  if (
    line.startsWith("\\\\") ||
    line.startsWith("\\@@SANDBOX-") ||
    line.startsWith("\\sandbox-exec: ")
  ) {
    return line.slice(1);
  }
  return line;
}

function childStderr(lines: string[]): string {
  if (lines.at(-1) === outputLimit) lines.pop();
  return lines.length === 0 ? "" : lines.map(unescapeChild).join("\n") + "\n";
}

function readError(reply: SshReply, stderr: string, executing: boolean): void {
  if (reply.rc === 255 && reply.stdout.length === 0 && reply.stderr.length === 0) {
    throw new DeferError(executing ? "transport" : "ssh");
  }
  const error = decodeDataPlaneError(stderr, reply.rc);
  if (error === undefined) return;
  const lines = stderr.split("\n").slice(0, -2);
  if (!executing && (reply.stdout.length !== 0 || lines.length !== 0)) {
    throw new DeferError("transport");
  }
  const reason =
    error.code === "tool_missing"
      ? "ToolchainMissing"
      : error.code === "preempted"
        ? "preempted"
        : "client_error";
  throw new DeferError(
    reason,
    executing
      ? {
          stdout: childText.decode(reply.stdout),
          stderr: childStderr(lines),
        }
      : {},
  );
}

export function structuredLine(reply: SshReply): string {
  readError(reply, childText.decode(reply.stderr), false);
  if (
    reply.rc !== 0 ||
    !reply.sent ||
    reply.stderr.length !== 0 ||
    reply.stdout.length > maxLineBytes + 1
  ) {
    throw new DeferError("transport");
  }
  try {
    const text = wireText.decode(reply.stdout);
    const head = text.slice(0, -1);
    if (
      !text.endsWith("\n") ||
      head.includes("\n") ||
      head.includes("\r") ||
      head !== head.trim()
    ) {
      throw new DeferError("transport");
    }
    return text;
  } catch {
    throw new DeferError("transport");
  }
}

export function structured<T>(reply: SshReply, schema: { parse(value: unknown): T }): T {
  const line = structuredLine(reply);
  try {
    return schema.parse(decodeWireJson(line));
  } catch {
    throw new DeferError("transport");
  }
}

function exactTimeout(bytes: Uint8Array, request: ExecRequest): boolean {
  const trailer = bytes.lastIndexOf(10, bytes.length - 2) + 1;
  if (trailer < 2) return false;
  const marker = bytes.lastIndexOf(10, trailer - 2) + 1;
  const expected = formatTimeoutMarker(request.args.argv, request.args.timeoutS) + "\n";
  return Buffer.from(bytes.subarray(marker, trailer)).equals(Buffer.from(expected));
}

/** Child stdout and stderr use lossy UTF-8 decoding because the reply carries strings. */
export type ExecReply = Awaited<
  ReturnType<Awaited<ReturnType<RunClientDependencies["connect"]>>["exec"]>
>;

export function execReply(reply: SshReply, request: ExecRequest): ExecReply {
  const stderr = childText.decode(reply.stderr);
  readError(reply, stderr, true);
  const lines = stderr.split("\n");
  const status = lines.at(-2)?.split(" ") ?? [];
  const timing = isNodeTimeout(reply.rc, stderr, request.args.argv, request.args.timeoutS);
  if (
    !reply.sent ||
    timing.kind === "transport-error" ||
    !Number.isFinite(Number(status[2])) ||
    !Number.isFinite(Number(status[3]))
  ) {
    throw new DeferError("transport");
  }
  const timedOut = timing.kind === "timeout";
  if (timedOut && !exactTimeout(reply.stderr, request)) throw new DeferError("transport");
  const child = lines.slice(0, timedOut ? -3 : -2);
  return {
    rc: reply.rc,
    timedOut,
    stdout: childText.decode(reply.stdout),
    stderr: childStderr(child),
  };
}
