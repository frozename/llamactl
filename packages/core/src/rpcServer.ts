import { spawn } from "node:child_process";
import { connect } from "node:net";
import { join } from "node:path";

import type { ResolvedEnv } from "./types.js";

import { getEngineScopeLauncher, scopeRequiredRefusal } from "./engines/scope.js";
import { resolveEnv } from "./env.js";
import {
  isRecordedPidGone,
  type PidIdentityDeps,
  terminateVerifiedPid,
  verifyPidFile,
} from "./pidIdentity.js";
import { hasManagedRuntimeMarker } from "./residency/managed-runtime.js";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "./safe-fs.js";

/**
 * Distinct failure modes `checkRpcServerAvailable()` can surface. Each
 * reason pairs with a `hint` string intended to be copy-pasteable —
 * operators who hit `rpc-server-missing` can copy the cmake line
 * verbatim to rebuild llama.cpp with RPC enabled.
 */
export type RpcServerDoctorReason =
  | "LLAMA_CPP_BIN-unset"
  | "LLAMA_CPP_BIN-missing"
  | "rpc-server-missing"
  | "rpc-server-not-executable";

export interface RpcServerDoctorResult {
  ok: boolean;
  /** Resolved path to rpc-server when `ok: true` or when we got as far
   *  as locating the file (e.g. not-executable). Null otherwise. */
  path: string | null;
  /** Echo of the resolved $LLAMA_CPP_BIN; null only when the env var
   *  itself was unset. */
  llamaCppBin: string | null;
  reason?: RpcServerDoctorReason;
  hint?: string;
}

/**
 * Preflight check for `$LLAMA_CPP_BIN/rpc-server`. llama.cpp only
 * builds `rpc-server` when configured with `-DGGML_RPC=ON`, so a stock
 * build lacks it. This helper maps each failure mode to a structured
 * reason + copy-pasteable hint so apply-time preflight and the
 * `llamactl agent rpc-doctor` CLI can both surface the same message
 * shape. Pure fs — no network, no spawn.
 */
export function checkRpcServerAvailable(
  env: NodeJS.ProcessEnv = process.env,
): RpcServerDoctorResult {
  const bin = env["LLAMA_CPP_BIN"]?.trim();
  if (!bin) {
    return {
      ok: false,
      path: null,
      llamaCppBin: null,
      reason: "LLAMA_CPP_BIN-unset",
      hint: "set $LLAMA_CPP_BIN to the llama.cpp build/bin directory",
    };
  }
  if (!existsSync(bin)) {
    return {
      ok: false,
      path: null,
      llamaCppBin: bin,
      reason: "LLAMA_CPP_BIN-missing",
      hint: `LLAMA_CPP_BIN=${bin} does not exist`,
    };
  }
  const rpc = join(bin, "rpc-server");
  if (!existsSync(rpc)) {
    return {
      ok: false,
      path: null,
      llamaCppBin: bin,
      reason: "rpc-server-missing",
      hint:
        "rpc-server is built only when llama.cpp is configured with " +
        "-DGGML_RPC=ON. From your llama.cpp source tree: " +
        "cmake -B build -DGGML_RPC=ON && cmake --build build --target rpc-server",
    };
  }
  try {
    accessSync(rpc, constants.X_OK);
  } catch {
    return {
      ok: false,
      path: rpc,
      llamaCppBin: bin,
      reason: "rpc-server-not-executable",
      hint: `chmod +x ${rpc}`,
    };
  }
  return { ok: true, path: rpc, llamaCppBin: bin };
}

/**
 * llama.cpp RPC worker (`rpc-server`) lifecycle. A worker binds a TCP
 * port and serves a slice of the coordinating llama-server's model
 * compute. This module mirrors server.ts's surface so apply.ts can
 * manage workers and coordinators through the same mental model.
 *
 * RPC readiness is a plain TCP connect probe — rpc-server has no
 * HTTP /health endpoint. Two seconds at 100 ms intervals is enough
 * for the real binary to finish its model-shard load on a warm disk.
 *
 * #806 require mode: when an engine scope is required, starting an
 * rpc-server worker is refused instead of silently falling back to a
 * direct spawn, because workers are always direct spawns inside the
 * agent cgroup with no systemd scope path.
 */

export type RpcServerEvent =
  | { type: "launch"; pid: number; command: string; args: string[] }
  | { type: "waiting"; attempt: number }
  | { type: "ready"; pid: number; endpoint: string }
  | { type: "timeout"; pid: number }
  | { type: "exited"; code: number | null };

export interface StartRpcServerOptions {
  /** Host to bind on; defaults to 0.0.0.0 so the coordinator can reach it. */
  host?: string;
  /** Port to bind on; required — the coordinator's --rpc url embeds it. */
  port: number;
  /** Optional model path the worker preloads (leaves out by default). */
  modelPath?: string;
  extraArgs?: string[];
  timeoutSeconds?: number;
  onEvent?: (e: RpcServerEvent) => void;
  resolved?: ResolvedEnv;
  env?: NodeJS.ProcessEnv;
  /**
   * Aborting before the readiness poll settles SIGTERMs the spawned rpc-server.
   * Once startRpcServer returns (ready or timeout) the listener is detached, so
   * a later abort leaves the process to the caller (stopRpcServer) — callers
   * such as the router's bridgeEventStream abort when their stream completes.
   */
  signal?: AbortSignal;
}

export interface StartRpcServerResult {
  ok: boolean;
  pid: number | null;
  endpoint: string;
  error?: string;
}

export interface RpcServerStatus {
  state: "up" | "down";
  endpoint: string | null;
  pid: number | null;
  host: string | null;
  port: number | null;
}

function pidFile(resolved: ResolvedEnv): string {
  return join(resolved.LOCAL_AI_RUNTIME_DIR, "rpc-server.pid");
}
function stateFile(resolved: ResolvedEnv): string {
  return join(resolved.LOCAL_AI_RUNTIME_DIR, "rpc-server.state");
}
function logFile(resolved: ResolvedEnv): string {
  return join(resolved.LLAMA_CPP_LOGS, "rpc-server.log");
}

export function rpcServerPidFile(resolved: ResolvedEnv = resolveEnv()): string {
  return pidFile(resolved);
}

function readPid(resolved: ResolvedEnv): number | null {
  const file = pidFile(resolved);
  if (!existsSync(file)) return null;
  try {
    const n = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface PersistedState {
  pid: number;
  host: string;
  port: number;
}

function writeState(resolved: ResolvedEnv, state: PersistedState): void {
  mkdirSync(resolved.LOCAL_AI_RUNTIME_DIR, { recursive: true });
  writeFileSync(stateFile(resolved), JSON.stringify(state));
}

function readState(resolved: ResolvedEnv): PersistedState | null {
  const file = stateFile(resolved);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as PersistedState;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.host === "string" &&
      typeof parsed.port === "number"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function clearTracking(resolved: ResolvedEnv): void {
  try {
    unlinkSync(pidFile(resolved));
  } catch {
    // Best-effort cleanup; failures are not actionable here.
  }
  try {
    unlinkSync(stateFile(resolved));
  } catch {
    // Best-effort cleanup; failures are not actionable here.
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- Public RPC status API is async-compatible with other server operations.
export async function rpcServerStatus(
  resolved: ResolvedEnv = resolveEnv(),
): Promise<RpcServerStatus> {
  const storedPid = readPid(resolved);
  const verdict = storedPid === null ? null : verifyPidFile(pidFile(resolved), storedPid);
  const pid = verdict === "alive" ? storedPid : null;
  const persisted = readState(resolved);
  // A recorded pid that is provably gone (or absent) clears tracking; an
  // unknown verdict keeps it — the record may still belong to our process.
  if (pid === null && verdict !== "unknown" && (storedPid !== null || persisted !== null)) {
    clearTracking(resolved);
  }
  if (pid === null) {
    return { state: "down", endpoint: null, pid: null, host: null, port: null };
  }
  const host = persisted ? persisted.host : null;
  const port = persisted ? persisted.port : null;
  return {
    state: "up",
    endpoint: host && port ? `${host}:${String(port)}` : null,
    pid,
    host,
    port,
  };
}

export async function startRpcServer(opts: StartRpcServerOptions): Promise<StartRpcServerResult> {
  const env = opts.env ?? process.env;
  const resolved = opts.resolved ?? resolveEnv(env);
  if (hasManagedRuntimeMarker(resolved.LOCAL_AI_RUNTIME_DIR)) {
    return { ok: false, pid: null, endpoint: "", error: "ManagedRpcServerUnavailable" };
  }
  return await startUnmanagedRpcServer(opts, resolved);
}

// #806 require mode: rpc-server workers are always direct spawns inside
// the agent cgroup (no systemd scope path), so a node that requires
// engine scopes refuses them instead of silently falling back, mirroring
// the private oMLX bootstrap refusal in modelhost.ts.
function requiredScopeRefusal(endpoint: string): StartRpcServerResult {
  return {
    ok: false,
    pid: null,
    endpoint,
    error: scopeRequiredRefusal("rpc-server has no scoped launch"),
  };
}

interface SpawnedWorker {
  pid: number;
  args: string[];
}

// Split out of startUnmanagedRpcServer to keep that orchestrator inside
// the cognitive-complexity gate (same pattern as server.ts).
function spawnWorker(
  bin: string,
  host: string,
  port: number,
  opts: StartRpcServerOptions,
  resolved: ResolvedEnv,
): SpawnedWorker {
  mkdirSync(resolved.LLAMA_CPP_LOGS, { recursive: true });
  const logFd = openSync(logFile(resolved), "a");
  const args = ["--host", host, "--port", String(port)];
  if (opts.modelPath) args.push("-m", opts.modelPath);
  if (opts.extraArgs) args.push(...opts.extraArgs);

  const child = spawn(bin, args, {
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  child.unref();
  closeSync(logFd);
  return { pid: child.pid ?? 0, args };
}

async function startUnmanagedRpcServer(
  opts: StartRpcServerOptions,
  resolved: ResolvedEnv,
): Promise<StartRpcServerResult> {
  const bin = join(resolved.LLAMA_CPP_BIN, "rpc-server");
  if (!existsSync(bin)) {
    return {
      ok: false,
      pid: null,
      endpoint: "",
      error: `rpc-server binary not found: ${bin}`,
    };
  }
  const host = opts.host ?? "0.0.0.0";
  const port = opts.port;
  const advertiseHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const endpoint = `${advertiseHost}:${String(port)}`;

  // Runs before stopRpcServer so a refused start never stops or clears an
  // existing rpc-server record, opens the log, or spawns.
  if (getEngineScopeLauncher()?.required === true) {
    return requiredScopeRefusal(endpoint);
  }

  // Refuse to start over a tracked pid whose identity cannot be proven —
  // the replacement would orphan the unverifiable process or fight it
  // for the port.
  const stopResult = await stopRpcServer({ resolved });
  if (!stopResult.stopped) {
    return {
      ok: false,
      pid: null,
      endpoint,
      error: `pid identity unknown for tracked pid ${String(stopResult.pid)} in ${pidFile(resolved)} — refusing to start over an unverifiable process`,
    };
  }

  const spawned = spawnWorker(bin, host, port, opts, resolved);
  const pid = spawned.pid;
  opts.onEvent?.({ type: "launch", pid, command: bin, args: spawned.args });

  if (pid === 0) {
    return { ok: false, pid: null, endpoint, error: "rpc-server failed to spawn" };
  }

  mkdirSync(resolved.LOCAL_AI_RUNTIME_DIR, { recursive: true });
  writeFileSync(pidFile(resolved), String(pid));
  writeState(resolved, { pid, host: advertiseHost, port });

  const killOnAbort = (): void => {
    try {
      if (isAlive(pid)) process.kill(pid, "SIGTERM");
    } catch {
      // Best-effort cleanup; failures are not actionable here.
    }
  };
  if (opts.signal) {
    if (opts.signal.aborted) killOnAbort();
    else opts.signal.addEventListener("abort", killOnAbort, { once: true });
  }

  const timeoutSeconds = opts.timeoutSeconds ?? 10;
  const outcome = await pollTcp(advertiseHost, port, timeoutSeconds, opts.onEvent, opts.signal);
  // Start has settled: stop killing, otherwise a long-lived signal (e.g. a
  // stream's AbortController) would kill a process the caller now owns.
  // Removing a once-listener that already fired is a no-op.
  opts.signal?.removeEventListener("abort", killOnAbort);
  if (outcome === "ready") {
    opts.onEvent?.({ type: "ready", pid, endpoint });
    return { ok: true, pid, endpoint };
  }
  opts.onEvent?.({ type: "timeout", pid });
  // If the spawned process already died (e.g. crashed before binding the
  // port), the tracking files point at a stale pid; reap them. When the
  // pid is still alive, leave it — the caller can explicitly stop it, and
  // tests treat timeout as failure and call stopRpcServer in afterEach.
  if (!isAlive(pid)) clearTracking(resolved);
  return { ok: false, pid, endpoint, error: "rpc-server readiness timeout" };
}

export interface StopRpcServerOptions {
  resolved?: ResolvedEnv;
  /**
   * Maximum seconds to wait after SIGTERM (default 5; values below 1 are raised to 1; polled in
   * 1 s steps). SIGKILL follows only if the identity re-verification returns "alive".
   */
  graceSeconds?: number;
  /** Identity resolver seams for tests; production uses the defaults. */
  identity?: PidIdentityDeps;
}

/**
 * Result returned unchanged by `rpcServerStop`. A `stopped: false` result means the PID identity
 * was "unknown" before signalling or after the grace wait, and tracking files are retained.
 * SIGKILL is issued only after a fresh "alive" identity re-verification.
 */
export interface StopRpcServerResult {
  /**
   * Whether the record was cleared or the verified stop path completed; `stopped: false` preserves
   * tracking files because identity was "unknown".
   */
  stopped: boolean;
  /** PID read from the tracking file, or null when there was no readable record. */
  pid: number | null;
  /**
   * Whether SIGKILL was issued after an "alive" re-verification; false does not mean SIGTERM was
   * not sent.
   */
  killed: boolean;
}

/**
 * Stop a tracked rpc-server and return a `StopRpcServerResult`. No readable record, or a "dead" or
 * "reused" record, is cleared without signalling. An "unknown" record returns `stopped: false`
 * with tracking files retained. An "alive" record receives SIGTERM; SIGKILL follows only if its
 * identity re-verification is "alive" after the grace wait. If that re-verification is "unknown",
 * the result is also `stopped: false` with tracking files retained, although SIGTERM was already
 * sent. Tracking files are removed only for a completed stop result.
 */
export async function stopRpcServer(opts: StopRpcServerOptions = {}): Promise<StopRpcServerResult> {
  const resolved = opts.resolved ?? resolveEnv();
  if (hasManagedRuntimeMarker(resolved.LOCAL_AI_RUNTIME_DIR)) {
    return { stopped: false, pid: null, killed: false };
  }
  const grace = Math.max(1, opts.graceSeconds ?? 5);
  const pid = readPid(resolved);
  if (pid === null) {
    clearTracking(resolved);
    return { stopped: true, pid, killed: false };
  }
  const recordPath = pidFile(resolved);
  // A live pid is not enough to signal: the command line must still be the
  // rpc-server this record describes.
  const identity: PidIdentityDeps = {
    ...opts.identity,
    expectCommand: { binary: "rpc-server" },
  };
  const verdict = verifyPidFile(recordPath, pid, identity);
  if (isRecordedPidGone(verdict)) {
    clearTracking(resolved);
    return { stopped: true, pid, killed: false };
  }
  // Only positive identity authorizes signalling; unknown and future verdicts
  // keep the tracking files so a later attempt can still find the process.
  if (verdict !== "alive") return { stopped: false, pid, killed: false };
  // The pid just verified — terminate it. The grace loop polls with kill(0)
  // only so the ps-backed verify cost stays bounded.
  const terminated = await terminateVerifiedPid(recordPath, pid, identity, grace);
  if (!terminated.stopped) return { stopped: false, pid, killed: false };
  clearTracking(resolved);
  return { stopped: true, pid, killed: terminated.killed };
}

async function pollTcp(
  host: string,
  port: number,
  timeoutSeconds: number,
  onEvent?: (e: RpcServerEvent) => void,
  signal?: AbortSignal,
): Promise<"ready" | "timeout"> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let attempt = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted) return "timeout";
    attempt++;
    const reachable = await tcpProbe(host, port, 500);
    if (reachable) return "ready";
    onEvent?.({ type: "waiting", attempt });
    await new Promise((r) => setTimeout(r, 100));
  }
  return "timeout";
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: timeoutMs });
    const done = (ok: boolean): void => {
      try {
        socket.destroy();
      } catch {
        // Best-effort cleanup; failures are not actionable here.
      }
      resolve(ok);
    };
    socket.once("connect", () => {
      done(true);
    });
    socket.once("error", () => {
      done(false);
    });
    socket.once("timeout", () => {
      done(false);
    });
  });
}
