import { formatTimeoutMarker, parseMarkers } from "@cell/contract";

export type CheckClass = "test" | "typecheck" | "lint" | "build";
export type Verdict =
  | { readonly ran: true; readonly timedOut: boolean }
  | { readonly ran: false; readonly reason: string };
export type RunnerCase = "disabled" | "client_missing" | "signaled" | "deadline" | "abort";

/** Interpret runner-owned outcomes before consulting the CLI exit interpreter. */
export function interpretRunner(outcome: RunnerCase): Verdict {
  switch (outcome) {
    case "disabled":
      return { ran: false, reason: "disabled" };
    case "client_missing":
      return { ran: false, reason: "spawn_failed" };
    case "signaled":
      return { ran: false, reason: "client_signaled" };
    case "deadline":
      return { ran: true, timedOut: true };
    case "abort":
      return { ran: true, timedOut: false };
  }
}

export type NodeTimeoutResult =
  | { readonly kind: "timeout" }
  | { readonly kind: "not-timeout" }
  | { readonly kind: "transport-error"; readonly reason: string };

function validSeconds(value: string): boolean {
  const parts = value.split(".");
  return (
    parts.length <= 2 &&
    /^(?:0|[1-9][0-9]*)$/.test(parts[0] ?? "") &&
    (parts.length === 1 || /^[0-9]{1,3}$/.test(parts[1] ?? ""))
  );
}

function validTrailer(line: string, rc: number): boolean {
  const parts = line.split(" ");
  const uint = /^(?:0|[1-9][0-9]*)$/;
  const tail = parts[4] ?? "";
  const peak = tail.slice(0, -2);
  return (
    parts.length === 5 &&
    parts[0] === "@@SANDBOX-RC" &&
    uint.test(parts[1] ?? "") &&
    Number(parts[1]) === rc &&
    rc <= 255 &&
    validSeconds(parts[2] ?? "") &&
    validSeconds(parts[3] ?? "") &&
    tail.endsWith("@@") &&
    uint.test(peak) &&
    Number.isSafeInteger(Number(peak))
  );
}

/** Validate protocol framing and the node's timeout line. */
export function isNodeTimeout(
  rc: number,
  stderr: string,
  argv: readonly [string, ...string[]],
  seconds: number,
): NodeTimeoutResult {
  const lines = stderr.split("\n");
  if (lines.at(-1) !== "" || !validTrailer(lines.at(-2) ?? "", rc)) {
    return { kind: "transport-error", reason: "invalid RC trailer" };
  }
  const body = lines.slice(0, -2);
  const candidates = body.filter((line) => line.startsWith("sandbox-exec: "));
  const protocol = body.filter((line) => line.startsWith("@@SANDBOX-"));
  if (
    protocol.some((line) => line !== "@@SANDBOX-OUTPUT-LIMIT@@") ||
    protocol.length > 1 ||
    (protocol.length === 1 &&
      body.indexOf(protocol[0] ?? "") !== body.length - candidates.length - 1)
  ) {
    return { kind: "transport-error", reason: "invalid protocol line ordering" };
  }
  if (candidates.length === 0) return { kind: "not-timeout" };
  if (candidates.length !== 1 || body.at(-1) !== formatTimeoutMarker(argv, seconds) || rc !== 124) {
    return { kind: "transport-error", reason: "invalid timeout marker" };
  }
  return { kind: "timeout" };
}

function legacyFailure(stderr: string): string | undefined {
  const clean = stderr
    .split(String.fromCharCode(27))
    .map((part, index) => (index === 0 ? part : part.replace(/^\[[0-9;]*m/, "")))
    .join("");
  const lines = clean.split("\n");
  const first = lines.find((line) => line !== "" && !line.startsWith("testhost-run: ")) ?? "";
  if (
    (first.includes("python") && first.includes(": can't open file ")) ||
    first.startsWith("Fatal Python error:") ||
    first.startsWith("PermissionError:")
  )
    return "spawn_failed";
  if (
    first === "Traceback (most recent call last):" &&
    clean.includes('File "<frozen ') &&
    !/File "(?!<frozen )/.test(clean)
  )
    return "spawn_failed";
  const trace = lines.lastIndexOf("Traceback (most recent call last):");
  const frame = lines[trace + 1] ?? "";
  const last = lines.filter((line) => line !== "").at(-1) ?? "";
  if (
    trace >= 0 &&
    frame.trimStart().startsWith('File "') &&
    frame.includes('/testhost-run",') &&
    ((last.split(":")[0] ?? "").endsWith("Error") ||
      (last.split(":")[0] ?? "").endsWith("Exception"))
  )
    return "client_crashed";
  return undefined;
}

/** Interpret CLI stderr and exit code; an omitted class uses the union of documented codes. */
function interpretDefer(stderr: string): Verdict {
  const rc = 75;
  const { marker } = parseMarkers(stderr, rc);
  if (marker?.kind === "defer") return { ran: false, reason: `defer:${marker.reason}` };
  const legacy = /^testhost-run: DEFER (.+)$/m.exec(stderr);
  if (legacy?.[1] !== undefined) return { ran: false, reason: `defer:${legacy[1].trim()}` };
  if (/^testhost-run: heavy-job lock .* not acquired within /m.test(stderr))
    return { ran: false, reason: "lock_not_acquired" };
  return { ran: false, reason: "not_run" };
}

export function interpretExit(rc: number, stderr: string, checkClass?: CheckClass): Verdict {
  if (rc === 75) return interpretDefer(stderr);
  if (rc === 64) return { ran: false, reason: "usage" };
  if (
    rc === 124 &&
    (parseMarkers(stderr, rc).marker?.kind === "timeout" ||
      /^testhost-exec: .+ timed out after [1-9][0-9]*s$/m.test(stderr))
  )
    return { ran: true, timedOut: true };
  if (rc === 127 && stderr === "") return { ran: false, reason: "spawn_failed" };
  const failure = legacyFailure(stderr);
  if (failure !== undefined) return { ran: false, reason: failure };
  if (rc === 0 || rc === 1 || (rc === 2 && checkClass !== "test"))
    return { ran: true, timedOut: false };
  return { ran: false, reason: `unexpected_exit:${String(rc)}` };
}
