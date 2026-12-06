import type { ModelHostReadiness } from "./types.js";

import { isProcessAlive, psColumn, type SignalIdentity, verifyPidFile } from "../pidIdentity.js";

const POLL_MS = 100;
// A SIGKILLed process can take seconds to release model memory and its port, and must be reaped before kill(pid, 0) fails.
const KILL_WAIT_MS = 5_000;
// #367: an engine readiness or /v1/models probe body is decoded under this cap.
export const ENGINE_PROBE_MAX_BODY_BYTES = 1024 * 1024;
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readProbeBodyText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `engine probe body declares ${String(declared)} bytes, cap is ${String(maxBytes)}`,
    );
  }
  if (response.body === null) return "";
  if (signal?.aborted === true) {
    await response.body.cancel().catch(() => undefined);
    throw new Error("engine probe body read aborted");
  }

  const reader = response.body.getReader();
  const abortRead = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", abortRead, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        break;
      }
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        throw new Error(`engine probe body exceeded ${String(maxBytes)} bytes`);
      }
      chunks.push(chunk.value);
    }
  } finally {
    signal?.removeEventListener("abort", abortRead);
    if (!done) await reader.cancel().catch(() => undefined);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * The process-group id of `pid` (via `ps`), or null if it can't be read. Used
 * to decide whether a group-wide signal is safe: only when `pid` IS its own
 * group leader (pgid === pid).
 */
function processGroupId(pid: number): number | null {
  const parsed = Number.parseInt(psColumn(pid, "pgid") ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Resolve the signal target for `pid`: the whole process group (`-pid`) when
 * `pid` is its own group leader — true for our `detached: true` spawns and any
 * setsid'd server, so forked workers (e.g. oMLX Python workers) are reaped too
 * — otherwise just `pid`. The fallback means an adopted process that merely
 * shares another group (e.g. a hand-started `nohup` server) can never take its
 * unrelated group down with it: worst case equals a plain direct kill.
 */
function shutdownSignalTarget(pid: number): number {
  return pid > 1 && processGroupId(pid) === pid ? -pid : pid;
}

function signalGenerationMatches(pid: number, identity: SignalIdentity | undefined): boolean {
  const exact = identity?.deps?.verifyGeneration;
  return exact === undefined || exact(pid) === "alive";
}

function isGroupAlive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function trySignal(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch {
    // Best-effort cleanup; failures are not actionable here.
  }
}

function identityGatePasses(pid: number, identity: SignalIdentity | undefined): boolean {
  if (identity?.recordPath === undefined) return true;
  const verdict = verifyPidFile(identity.recordPath, pid, {
    ...identity.deps,
    ...(identity.expectCommand !== undefined ? { expectCommand: identity.expectCommand } : {}),
  });
  return verdict === "alive";
}

async function awaitGone(gone: () => boolean, deadlineMs: number): Promise<void> {
  while (!gone()) {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) return;
    await sleep(Math.min(POLL_MS, remaining));
  }
}

// Resolving a teardown while the pid is still alive would report a shutdown
// that never confirmed exit: a survivor past the wait is a failed shutdown,
// not a stopped process.
async function awaitProcessExit(pid: number, deadlineMs: number): Promise<void> {
  while (Date.now() < deadlineMs && isProcessAlive(pid)) {
    await sleep(POLL_MS);
  }
  if (isProcessAlive(pid)) {
    throw new Error(`process ${String(pid)} still alive after SIGKILL`);
  }
}

export async function gracefulShutdown(
  pid: number,
  graceMs = 10_000,
  identity?: SignalIdentity,
): Promise<void> {
  // When a tracking record is given, the pid must still be the process it was
  // recorded for before any signal goes out — recycled or unverifiable pids
  // are left running.
  if (identity?.recordPath !== undefined) {
    const verdict = verifyPidFile(identity.recordPath, pid, {
      ...identity.deps,
      ...(identity.expectCommand !== undefined ? { expectCommand: identity.expectCommand } : {}),
    });
    if (verdict !== "alive") return;
  }
  // Decide group-vs-direct ONCE, while the leader is alive: after it dies its
  // pgid is unreadable, but the group id (== the original pid) stays valid for
  // the SIGKILL sweep of any worker that ignored SIGTERM.
  const target = shutdownSignalTarget(pid);
  if (!signalGenerationMatches(pid, identity)) return;
  try {
    process.kill(target, "SIGTERM");
  } catch {
    // Best-effort cleanup; failures are not actionable here.
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return;
    }
    const remaining = deadline - Date.now();
    await sleep(Math.min(POLL_MS, Math.max(0, remaining)));
  }

  if (!signalGenerationMatches(pid, identity)) return;
  try {
    process.kill(target, "SIGKILL");
  } catch {
    // Best-effort cleanup; failures are not actionable here.
  }

  await awaitProcessExit(pid, Date.now() + KILL_WAIT_MS);
}

/**
 * #557: like gracefulShutdown, but when `pid` leads its own process group,
 * the stop is confirmed only once every group member has exited. An engine
 * whose leader exits at once can leave a forked worker that still holds the
 * model.
 *
 * Assumption: orphaned members are reaped by init/launchd once the leader
 * dies. A zombie still answers kill(-pgid, 0), the same assumption
 * `isProcessAlive` already makes for the leader. Under a non-reaping PID 1
 * or subreaper, it would time out and throw.
 *
 * A worker that calls setsid/setpgid leaves the group and is not covered;
 * such an engine needs a pid-tracked teardown instead.
 */
export async function gracefulShutdownGroup(
  pid: number,
  graceMs = 10_000,
  identity?: SignalIdentity,
): Promise<void> {
  // Same identity gate as gracefulShutdown: recycled or unverifiable pids are
  // left running.
  if (!identityGatePasses(pid, identity)) return;
  // Decide group-vs-direct once, while the leader is alive: after it dies its
  // pgid is unreadable, but the group id (== the original pid) stays valid.
  const target = shutdownSignalTarget(pid);
  if (!signalGenerationMatches(pid, identity)) return;
  trySignal(target, "SIGTERM");

  const gone = (): boolean => !isProcessAlive(pid) && (target > 0 || !isGroupAlive(target));
  await awaitGone(gone, Date.now() + graceMs);
  if (gone()) return;

  if (isProcessAlive(pid) && !signalGenerationMatches(pid, identity)) return;
  // If the leader is already dead, the group id cannot be reused while members
  // remain, so a group SIGKILL is still safe.
  trySignal(target, "SIGKILL");

  await awaitGone(gone, Date.now() + KILL_WAIT_MS);
  if (gone()) return;

  if (target < 0) {
    throw new Error(`process group ${String(pid)} still alive after SIGKILL`);
  }
  throw new Error(`process ${String(pid)} still alive after SIGKILL`);
}

async function fetchModelIds(
  endpoint: { host: string; port: number },
  timeoutMs: number,
): Promise<string[]> {
  const response = await fetch(
    `http://${formatHostForUrl(endpoint.host)}:${String(endpoint.port)}/v1/models`,
    {
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return [];
  }
  const body = JSON.parse(await readProbeBodyText(response, ENGINE_PROBE_MAX_BODY_BYTES)) as {
    data?: { id?: string }[];
  };
  return (body.data ?? []).map((model) => model.id ?? "").filter(Boolean);
}

/**
 * Single-shot serving-readiness probe (#220): GET <path> must answer
 * expectStatus (default exactly 200) and, when expectJson is set, a JSON
 * object body whose top-level keys strictly equal every expected value.
 * Fails closed — any fetch, parse, or deadline failure resolves false.
 */
export async function checkServingReadiness(
  endpoint: { host: string; port: number },
  readiness: ModelHostReadiness,
  opts: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): Promise<boolean> {
  try {
    const fetchImpl = opts.fetch ?? globalThis.fetch;
    const timeoutMs = opts.timeoutMs ?? 1_000;
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(
      `http://${formatHostForUrl(endpoint.host)}:${String(endpoint.port)}${readiness.path}`,
      { signal },
    );
    if (response.status !== (readiness.expectStatus ?? 200)) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    if (readiness.expectJson === undefined) {
      await response.body?.cancel().catch(() => undefined);
      return true;
    }
    const aborted = new Promise<null>((resolve) => {
      if (signal.aborted) resolve(null);
      else
        signal.addEventListener(
          "abort",
          () => {
            resolve(null);
          },
          { once: true },
        );
    });
    const body: unknown = await Promise.race([
      readProbeBodyText(response, ENGINE_PROBE_MAX_BODY_BYTES, signal).then((text): unknown =>
        JSON.parse(text),
      ),
      aborted,
    ]);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return false;
    }
    const record = body as Record<string, unknown>;
    return Object.entries(readiness.expectJson).every(([key, value]) => record[key] === value);
  } catch {
    return false;
  }
}

async function fetchReadinessOk(
  endpoint: { host: string; port: number },
  readiness: ModelHostReadiness,
  timeoutMs: number,
): Promise<boolean> {
  return await checkServingReadiness(endpoint, readiness, { timeoutMs });
}

export async function pollUntilModelIds(
  endpoint: { host: string; port: number },
  timeoutMs: number,
  readiness?: ModelHostReadiness,
): Promise<{ ready: boolean; modelIds: string[] }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const remaining = deadline - Date.now();
      const modelIds = await fetchModelIds(endpoint, Math.min(1000, Math.max(1, remaining)));
      if (modelIds.length > 0) {
        const readinessRemaining = deadline - Date.now();
        const readinessOk =
          readiness === undefined ||
          (await fetchReadinessOk(
            endpoint,
            readiness,
            Math.min(1000, Math.max(1, readinessRemaining)),
          ));
        if (readinessOk) {
          return { ready: true, modelIds };
        }
      }
    } catch {
      // Best-effort cleanup; failures are not actionable here.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await sleep(Math.min(250, remaining));
  }
  return { ready: false, modelIds: [] };
}
