import {
  type DataPlaneError,
  encodeDataPlaneError,
  formatTimeoutMarker,
  type StreamResult,
  StreamResultSchema,
} from "@cell/contract";

import type { DataPlaneExecRequest, HandleDataPlaneInput } from "./types.js";

import { ChildStderr } from "./stderr.js";
import { maxLineBytes } from "./wire.js";

export const errors = {
  header: { code: "reject", sshExit: 65, message: "Invalid request header" },
  lease_invalid: { code: "lease_invalid", sshExit: 65, message: "Invalid lease" },
  preempted: { code: "preempted", sshExit: 69, message: "Lease preempted" },
  grant: { code: "reject", sshExit: 65, message: "Verb not granted" },
  implementation: { code: "unavailable", sshExit: 69, message: "Verb not implemented" },
  reject: { code: "reject", sshExit: 65, message: "Invalid request arguments or body" },
  quota: { code: "quota", sshExit: 65, message: "Request exceeds lease limits" },
  unavailable: { code: "unavailable", sshExit: 69, message: "Workspace unavailable" },
  bodyBudget: { code: "unavailable", sshExit: 69, message: "Sync body capacity unavailable" },
  bodyTimeout: { code: "unavailable", sshExit: 69, message: "Request body deadline exceeded" },
  replay: { code: "reject", sshExit: 65, message: "Exec ID already used" },
  backend: { code: "unavailable", sshExit: 69, message: "Backend unavailable" },
  tool: { code: "tool_missing", sshExit: 69, message: "Requested toolchain not verified" },
  policy: { code: "reject", sshExit: 65, message: "Policy refused" },
  operation: { code: "unavailable", sshExit: 69, message: "Operation unavailable" },
} as const satisfies Record<string, DataPlaneError>;

export type Outcome =
  | { readonly ok: false; readonly error: DataPlaneError }
  | { readonly ok: true; readonly stdout: Uint8Array }
  | { readonly ok: true; readonly trailer: string; readonly rc: number };

export function failure(error: DataPlaneError): Outcome {
  return { ok: false, error };
}

const encoder = new TextEncoder();
const seconds = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 3 });

function unsignedZero(value: number): number {
  return value === 0 || (typeof value === "number" && value < 0 && seconds.format(value) === "-0")
    ? 0
    : value;
}

export function executionResult(request: DataPlaneExecRequest, value: StreamResult): Outcome {
  const parsed = StreamResultSchema.safeParse({
    ...value,
    secs: unsignedZero(value.secs),
    cpuS: unsignedZero(value.cpuS),
  });
  if (!parsed.success) return failure(errors.operation);
  const { rc, secs, cpuS, peakRssKiB, timedOut } = parsed.data;
  const timeout = timedOut
    ? `${formatTimeoutMarker(request.args.argv, request.args.timeoutS)}\n`
    : "";
  const trailer = `${timeout}@@SANDBOX-RC ${String(rc)} ${seconds.format(secs)} ${seconds.format(cpuS)} ${String(peakRssKiB)}@@\n`;
  return { ok: true, trailer, rc };
}

export function structuredResult(reply: unknown): Outcome {
  const line = encoder.encode(`${JSON.stringify(reply)}\n`);
  return line.length - 1 <= maxLineBytes ? { ok: true, stdout: line } : failure(errors.operation);
}

export class ReplyPipe {
  private readonly stdout: HandleDataPlaneInput["stdout"];
  private readonly stderr: HandleDataPlaneInput["stderr"];
  private sealed = false;
  private readonly childStderr: ChildStderr;
  private limited = false;

  constructor({ stdout, stderr }: Pick<HandleDataPlaneInput, "stdout" | "stderr">) {
    this.stdout = stdout;
    this.stderr = stderr;
    this.childStderr = new ChildStderr(stderr);
  }

  readonly stream = {
    stdout: (bytes: Uint8Array): void => {
      if (!this.sealed) this.stdout(bytes);
    },
    stderr: (bytes: Uint8Array): void => {
      if (!this.sealed) this.childStderr.push(bytes);
    },
  };

  limit(value: boolean): void {
    this.limited = value;
  }

  private err(error: DataPlaneError): number {
    let encoded: ReturnType<typeof encodeDataPlaneError>;
    try {
      encoded = encodeDataPlaneError(error);
    } catch {
      encoded = encodeDataPlaneError(errors.operation);
    }
    this.stderr(encoder.encode(encoded.line));
    return encoded.sshExit;
  }

  finish(outcome: Outcome): number {
    this.sealed = true;
    this.childStderr.finish();
    if (this.limited) this.stderr(encoder.encode("@@SANDBOX-OUTPUT-LIMIT@@\n"));
    if (!outcome.ok) return this.err(outcome.error);
    if ("trailer" in outcome) {
      this.stderr(encoder.encode(outcome.trailer));
      return outcome.rc;
    }
    this.stdout(outcome.stdout);
    return 0;
  }
}
