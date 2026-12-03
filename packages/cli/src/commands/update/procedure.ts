import type { AgentEndpoint } from "./probes.js";
import type { ServiceInfo, ServiceManager } from "./services.js";

// The ordered update procedure. `controller serve` exits by itself ~20 s after
// the checkout's HEAD moves (source-staleness reload), and new code may need
// new dependencies before it can start, so the controller is stopped before the
// switch and started only after `bun install`. The heavy-job lock is taken
// before the stop and held until the start, so nothing waits on it while the
// controller is down. The agent never reloads itself; it is restarted last,
// once managed hosts are idle. The KillMode/cgroup guard is re-read from fresh
// unit state right before every stop and restart, so a model engine that joined
// a unit's cgroup after the preflight still blocks it. Rollback is the same
// procedure pointed at the previous ref, and whatever fails, the controller is
// started again at the end.
// `--agent-only` runs the same procedure for a worker node whose controller is
// handed to a central one: the controller is neither stopped, started nor
// awaited (it is null in the context and the `agentOnly` opt-in drops those
// steps), so only the agent is driven.
import {
  type LockHandle,
  type ManagedHost,
  ownerTransportRestartRefusal,
  type UpdateDeps,
} from "./deps.js";
import { type BranchMode, describeMode, type GitFn, resolveCommit, switchTo } from "./git.js";
import { agentHealthy, hostBaseUrl, hostIdle, hostReady, negotiateOutcome } from "./probes.js";
import { unitKillModeProblems } from "./services.js";

export type DeployStep =
  | { kind: "await-controller" }
  | { kind: "install" }
  | { kind: "lock" }
  | { kind: "unlock" }
  | { kind: "restart-agent" }
  | { kind: "start-controller" }
  | { kind: "stop-controller" }
  | { kind: "switch"; sha: string; mode: BranchMode }
  | { kind: "verify"; sha: string }
  | { kind: "wait-idle"; seconds: number };

export interface DeployStepsInput {
  sha: string;
  mode: BranchMode;
  depsChanged: boolean;
  waitIdleSec: number;
  restartAgent: boolean;
  /** A heavy-job lock is configured: hold it from before the stop until the start. */
  lock: boolean;
  /** Worker node whose controller is central: never stop, start or await the controller. */
  agentOnly?: boolean;
}

export function buildDeploySteps(o: DeployStepsInput): DeployStep[] {
  const locked = o.lock && o.depsChanged;
  const agentOnly = o.agentOnly === true;
  return [
    ...(locked ? [{ kind: "lock" } as const] : []),
    ...(agentOnly ? [] : [{ kind: "stop-controller" } as const]),
    { kind: "switch", sha: o.sha, mode: o.mode },
    ...(o.depsChanged ? [{ kind: "install" } as const] : []),
    ...(agentOnly ? [] : [{ kind: "start-controller" } as const]),
    ...(locked ? [{ kind: "unlock" } as const] : []),
    ...(agentOnly ? [] : [{ kind: "await-controller" } as const]),
    ...(o.restartAgent
      ? [{ kind: "wait-idle", seconds: o.waitIdleSec } as const, { kind: "restart-agent" } as const]
      : []),
    { kind: "verify", sha: o.sha },
  ];
}

export interface InstallCommand {
  argv: string[];
  capped: boolean;
  warnings: string[];
}

export const INSTALL_MEMORY_LIMITS = ["MemoryHigh=12G", "MemoryMax=16G", "MemorySwapMax=1G"];

/**
 * `bun install --frozen-lockfile --ignore-scripts`, memory-capped in a
 * transient systemd scope at a high OOM score when the host supports it
 * (systemd 255 rejects OOMScoreAdjust on scopes, hence choom). The heavy-job
 * lock is held around it by the procedure (`lock`/`unlock` steps), not here,
 * so its wait never eats into the install timeout.
 */
export function buildInstallCommand(o: {
  bun: string;
  platform: NodeJS.Platform;
  which: (bin: string) => string | null;
}): InstallCommand {
  const warnings: string[] = [];
  let argv = [o.bun, "install", "--frozen-lockfile", "--ignore-scripts"];
  const capped =
    o.platform === "linux" && o.which("systemd-run") !== null && o.which("choom") !== null;
  if (capped) {
    const limits = INSTALL_MEMORY_LIMITS.flatMap((l) => ["-p", l]);
    argv = [
      "systemd-run",
      "--user",
      "--scope",
      "--collect",
      "-q",
      ...limits,
      "--",
      "choom",
      "-n",
      "900",
      "--",
      ...argv,
    ];
  } else {
    warnings.push("systemd-run/choom unavailable: bun install runs without a memory cap");
  }
  return { argv, capped, warnings };
}

export type LogSource = { kind: "file"; path: string } | { kind: "journal" } | { kind: "none" };

export function controllerLogSource(info: ServiceInfo, override: string | null): LogSource {
  if (override !== null) return { kind: "file", path: override };
  if (info.stdoutPath !== null) return { kind: "file", path: info.stdoutPath };
  return info.journal ? { kind: "journal" } : { kind: "none" };
}

export interface SnapshotHost extends ManagedHost {
  /** A manifest exists, so the controller reports this host every pass. */
  reconciled: boolean;
}

export interface DeployTimeouts {
  /** How long a rollback waits for the heavy-job lock before going ahead without it. */
  rollbackLockWaitSec: number;
  controllerReportMs: number;
  controllerSettleMs: number;
  serviceStopMs: number;
  /**
   * Grace for a unit to reach `running` after a start: launchd shows the job
   * as `state = xpcproxy` (the spawn trampoline) for ~100-200 ms, and a
   * ThrottleInterval keeps it out of `running` for up to 30 s after a failed
   * spawn, so 45 s covers a retry plus margin.
   */
  controllerStartMs: number;
  agentHealthyMs: number;
  hostReadyMs: number;
  restartedHostReadyMs: number;
  installMs: number;
  pollMs: number;
  idlePollMs: number;
}

export const DEFAULT_TIMEOUTS: DeployTimeouts = {
  rollbackLockWaitSec: 300,
  controllerReportMs: 90_000,
  controllerSettleMs: 25_000,
  serviceStopMs: 30_000,
  controllerStartMs: 45_000,
  agentHealthyMs: 60_000,
  hostReadyMs: 60_000,
  restartedHostReadyMs: 600_000,
  installMs: 900_000,
  pollMs: 2000,
  idlePollMs: 5000,
};

export interface DeployContext {
  deps: UpdateDeps;
  git: GitFn;
  repo: string;
  manager: ServiceManager;
  /** Null in agent-only mode: a worker node whose controller is central. */
  controller: ServiceInfo | null;
  agent: ServiceInfo;
  agentEndpoint: AgentEndpoint;
  /** Environment that resolves the runtime dir the controller writes pid files to. */
  hostsEnv: NodeJS.ProcessEnv;
  snapshot: SnapshotHost[];
  install: InstallCommand;
  controllerLog: LogSource;
  timeouts: DeployTimeouts;
  /** The heavy-job lock; `handle` is set while it is held. */
  lock: HeavyLock | null;
  /** Aborted by SIGINT/SIGTERM: finish the current step, run nothing more. */
  signal: AbortSignal;
}

export interface HeavyLock {
  path: string;
  handle: LockHandle | null;
}

export interface StepResult {
  step: DeployStep["kind"];
  ok: boolean;
  detail: string;
  warnings: string[];
  refusal?: "private-owner-transport";
}

export interface DeployOutcome {
  ok: boolean;
  results: StepResult[];
  /** The procedure invoked the service manager to restart the agent. */
  agentRestartAttempted: boolean;
  /** A signal stopped the procedure. */
  interrupted: boolean;
}

interface RunState {
  agentRestartAttempted: boolean;
  logOffset: number;
  /** Offset into the controller's stderr file, when it is separate from stdout. */
  errLogOffset: number;
  startedAtMs: number;
  /** Hosts whose pid changed: the controller restarted them. */
  restartedHosts: Set<string>;
}

type StepOutcome = Omit<StepResult, "step">;

const ok = (detail: string, warnings: string[] = []): StepOutcome => ({
  ok: true,
  detail,
  warnings,
});
const fail = (detail: string, warnings: string[] = []): StepOutcome => ({
  ok: false,
  detail,
  warnings,
});
const short = (sha: string): string => sha.slice(0, 7);

const inactiveDetail = (name: string, graceMs: number, lastState: string | null): string =>
  `${name} is not active after ${String(graceMs / 1000)} s (last state: ${lastState ?? "not loaded"})`;

export const INTERRUPTED = "interrupted by a signal";

/** launchd's spawn trampoline states and systemd's activating: worth a grace wait. */
const SPAWNING_STATES = new Set(["xpcproxy", "spawn scheduled", "activating"]);

/**
 * Wait for a just-started or just-restarted unit to report active. launchd
 * keeps a freshly bootstrapped job at `state = xpcproxy` until the spawn
 * completes, so an inactive reading right after a start is not yet a failure.
 */
async function awaitActive(
  ctx: DeployContext,
  unit: ServiceInfo,
  graceMs: number,
): Promise<{ active: boolean; lastState: string | null }> {
  const deadline = ctx.deps.now() + graceMs;
  for (;;) {
    if (await ctx.manager.isActive(unit)) return { active: true, lastState: null };
    if (ctx.signal.aborted || ctx.deps.now() >= deadline) {
      return { active: false, lastState: await ctx.manager.state(unit) };
    }
    await ctx.deps.sleep(ctx.timeouts.pollMs, ctx.signal);
  }
}

async function pollUntil(
  ctx: DeployContext,
  timeoutMs: number,
  intervalMs: number,
  probe: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = ctx.deps.now() + timeoutMs;
  for (;;) {
    if (await probe()) return true;
    if (ctx.deps.now() >= deadline || ctx.signal.aborted) return false;
    await ctx.deps.sleep(intervalMs, ctx.signal);
  }
}

export function stepLabel(
  step: DeployStep,
  ctx: Pick<DeployContext, "agent" | "controller">,
): string {
  switch (step.kind) {
    case "lock":
      return "taking the heavy-job lock before stopping anything";
    case "unlock":
      return "releasing the heavy-job lock";
    case "stop-controller":
      return ctx.controller === null
        ? "stopping the controller"
        : `stopping ${ctx.controller.name} (managed model hosts keep serving)`;
    case "switch":
      return `switching the checkout to ${short(step.sha)} on ${describeMode(step.mode)}`;
    case "install":
      return "bun install --frozen-lockfile --ignore-scripts (dependencies changed)";
    case "start-controller":
      return ctx.controller === null
        ? "starting the controller"
        : `starting ${ctx.controller.name}`;
    case "await-controller":
      return "waiting for the controller to re-adopt the managed hosts";
    case "wait-idle":
      return `waiting up to ${String(step.seconds)} s for idle model hosts before restarting the agent`;
    case "restart-agent":
      return `restarting ${ctx.agent.name}`;
    case "verify":
      return "verifying";
  }
}

/**
 * Hold the heavy-job lock before anything is stopped. An --apply takes it up
 * front (and refuses without it), so this only waits in a rollback, which
 * then goes ahead without the lock rather than leave the failed code running.
 */
async function takeLock(ctx: DeployContext): Promise<StepOutcome> {
  const lock = ctx.lock;
  if (lock === null) return ok("no heavy-job lock configured");
  if (lock.handle !== null) return ok(`holding ${lock.path}`);
  const wait = ctx.timeouts.rollbackLockWaitSec;
  lock.handle = await ctx.deps.acquireLock(lock.path, wait, ctx.signal);
  if (lock.handle !== null) return ok(`holding ${lock.path}`);
  if (ctx.signal.aborted) return fail(INTERRUPTED);
  return ok(`proceeding without ${lock.path}`, [
    `could not take the heavy-job lock within ${String(wait)} s; going ahead without it (bun install stays memory-capped)`,
  ]);
}

function releaseLock(ctx: DeployContext): StepOutcome {
  const lock = ctx.lock;
  const handle = lock?.handle ?? null;
  if (lock === null || handle === null) return ok("no heavy-job lock held");
  handle.release();
  lock.handle = null;
  return ok(`released ${lock.path}`);
}

/**
 * The KillMode/cgroup guard re-read from fresh unit state. A model engine can
 * join a unit's cgroup after the preflight (while the heavy-job lock is waited
 * on, say), so the preflight answer is not trusted at stop time. Only systemd
 * units have a KillMode. A unit that was loaded at preflight but now reads as
 * unloaded or without a KillMode (a transient `systemctl show` failure, say)
 * fails closed: the guard cannot be evaluated, so the stop is refused. A unit
 * that was not loaded at preflight has nothing to stop and is left alone.
 */
async function killModeRecheck(ctx: DeployContext, unit: ServiceInfo): Promise<string | null> {
  if (ctx.manager.kind !== "systemd") return null;
  const fresh = await ctx.manager.describe(unit.role, unit.name, unit.explicit);
  if (unit.loaded && (!fresh.loaded || fresh.killMode === null)) {
    return `could not re-read ${unit.name} from systemd (it was loaded at preflight), so its KillMode/cgroup guard cannot be checked`;
  }
  if (!fresh.loaded) return null;
  return unitKillModeProblems(fresh, ctx.snapshot, ctx.deps.readFile)[0] ?? null;
}

/** Stops the controller, re-checking first that the stop cannot kill an engine. */
async function stopController(ctx: DeployContext): Promise<StepOutcome> {
  const controller = ctx.controller;
  if (controller === null) return fail("no controller in agent-only mode");
  const problem = await killModeRecheck(ctx, controller);
  if (problem !== null) return fail(`refusing to stop ${controller.name}: ${problem}`);
  const r = await ctx.manager.stop(controller);
  const stopped = await pollUntil(
    ctx,
    ctx.timeouts.serviceStopMs,
    ctx.timeouts.pollMs,
    async () => !(await ctx.manager.isActive(controller)),
  );
  if (stopped) return ok(`${controller.name} stopped`);
  return fail(`could not stop ${controller.name}: ${r.stderr.trim() || `exit ${String(r.code)}`}`);
}

async function switchCheckout(
  ctx: DeployContext,
  sha: string,
  mode: BranchMode,
): Promise<StepOutcome> {
  const err = await switchTo(ctx.git, sha, mode);
  return err === null ? ok(`HEAD ${short(sha)} on ${describeMode(mode)}`) : fail(err);
}

function tail(text: string, lines: number): string {
  return text.trim().split("\n").slice(-lines).join(" | ");
}

async function install(ctx: DeployContext): Promise<StepOutcome> {
  // Its own process group: a timeout or a signal kills everything it started.
  const r = await ctx.deps.exec(ctx.install.argv, {
    cwd: ctx.repo,
    timeoutMs: ctx.timeouts.installMs,
    processGroup: true,
    signal: ctx.signal,
  });
  if (r.code === 0) {
    const how = [
      ctx.install.capped ? "memory-capped" : "uncapped",
      (ctx.lock?.handle ?? null) === null ? null : "under the heavy-job lock",
    ];
    return ok(
      `bun install done (${how.filter((s) => s !== null).join(", ")})`,
      ctx.install.warnings,
    );
  }
  return fail(
    `bun install failed (exit ${String(r.code)}): ${tail(r.stderr || r.stdout, 5)}`,
    ctx.install.warnings,
  );
}

async function startController(ctx: DeployContext, state: RunState): Promise<StepOutcome> {
  if (ctx.controller === null) return fail("no controller in agent-only mode");
  if (ctx.controllerLog.kind === "file") {
    state.logOffset = ctx.deps.fileSize(ctx.controllerLog.path) ?? 0;
  }
  const stderrPath = ctx.controller.stderrPath;
  if (stderrPath !== null && stderrPath !== undefined && stderrPath !== ctx.controller.stdoutPath) {
    state.errLogOffset = ctx.deps.fileSize(stderrPath) ?? 0;
  }
  state.startedAtMs = ctx.deps.now();
  const r = await ctx.manager.start(ctx.controller);
  if (r.code === 0 || (await ctx.manager.isActive(ctx.controller))) {
    return ok(`${ctx.controller.name} started`);
  }
  return fail(
    `could not start ${ctx.controller.name}: ${r.stderr.trim() || `exit ${String(r.code)}`}`,
  );
}

export interface ControllerReports {
  /** `controller started pid=` seen. */
  started: boolean;
  /** At least one reconcile-pass line after the start line. */
  passSeen: boolean;
  /** Workload name → the actions reported for it since the start line. */
  actions: Map<string, Set<string>>;
  /** Workload name → its latest WARN report since the start line. */
  errors: Map<string, { action: string; error: string }>;
}

const REPORT_RE = /^\[[^\]]+\] (?:modelhost|modelrun)\/([^\s/]+) on [^\s:]+: ([a-z-]+)/;

const WARN_RE =
  /^\[[^\]]+\] WARN (?:modelhost|modelrun)\/([^\s/]+) on [^\s:]+: ([a-z-]+) error=(.*)$/;

/** What a controller's stdout since its (re)start says about the reconcile passes. */
export function parseControllerReports(text: string): ControllerReports {
  const out: ControllerReports = {
    started: false,
    passSeen: false,
    actions: new Map(),
    errors: new Map(),
  };
  for (const line of text.split("\n")) {
    if (line.startsWith("controller started pid=")) {
      out.started = true;
      continue;
    }
    if (!out.started || !line.startsWith("[")) continue;
    out.passSeen = true;
    const warn = WARN_RE.exec(line);
    if (warn?.[1] !== undefined && warn[2] !== undefined && warn[3] !== undefined) {
      out.errors.set(warn[1], { action: warn[2], error: warn[3] });
      continue;
    }
    const match = REPORT_RE.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    const set = out.actions.get(match[1]) ?? new Set<string>();
    set.add(match[2]);
    out.actions.set(match[1], set);
  }
  return out;
}

/** Expected hosts the controller has not yet reported as unchanged. */
export function missingAdoptions(
  reports: ControllerReports,
  expected: readonly string[],
): string[] {
  return expected.filter((name) => {
    const actions = reports.actions.get(name);
    return actions === undefined || !(actions.has("unchanged") || actions.has("converged"));
  });
}

async function readControllerOutput(ctx: DeployContext, state: RunState): Promise<string | null> {
  const controller = ctx.controller;
  if (controller === null) return null;
  const src = ctx.controllerLog;
  if (src.kind === "none") return null;
  if (src.kind === "journal") {
    return await ctx.manager.journalSince(controller, state.startedAtMs - 1000);
  }
  const size = ctx.deps.fileSize(src.path);
  if (size !== null && size < state.logOffset) state.logOffset = 0;
  const stdout = ctx.deps.readFileFrom(src.path, state.logOffset) ?? "";
  const stderrPath = controller.stderrPath;
  if (stderrPath === null || stderrPath === undefined || stderrPath === src.path) return stdout;
  const errSize = ctx.deps.fileSize(stderrPath);
  if (errSize !== null && errSize < state.errLogOffset) state.errLogOffset = 0;
  return `${stdout}${ctx.deps.readFileFrom(stderrPath, state.errLogOffset) ?? ""}`;
}

/**
 * Expected hosts the controller reported with an error but left untouched, and
 * whose pid is still the one from before the update: the old agent knows why
 * they fail and the new one should clear it on its own restart.
 */
function erroredButKept(
  ctx: DeployContext,
  reports: ControllerReports,
  missing: readonly string[],
): { names: string[]; warnings: string[] } {
  const pids = new Map(ctx.deps.listManagedHosts(ctx.hostsEnv).map((h) => [h.name, h.pid]));
  const names: string[] = [];
  const warnings: string[] = [];
  for (const name of missing) {
    const errored = reports.errors.get(name);
    if (errored === undefined) continue;
    if (errored.action !== "unchanged" && errored.action !== "converged") continue;
    const snapshot = ctx.snapshot.find((h) => h.name === name);
    const pid = pids.get(name);
    if (snapshot === undefined || pid !== snapshot.pid) continue;
    names.push(name);
    warnings.push(
      `${name}: the controller reports it ${errored.action} with error=${errored.error} (pid ${String(pid)} unchanged); treating it as adopted, the agent restart should clear it`,
    );
  }
  return { names, warnings };
}

/** Compare the managed hosts' pids with the snapshot taken before the update. */
function compareHostPids(
  ctx: DeployContext,
  state: RunState,
): { detail: string; warnings: string[] } {
  if (ctx.snapshot.length === 0) return { detail: "no managed model hosts", warnings: [] };
  const now = new Map(ctx.deps.listManagedHosts(ctx.hostsEnv).map((h) => [h.name, h.pid]));
  const warnings: string[] = [];
  const kept: string[] = [];
  for (const h of ctx.snapshot) {
    const pid = now.get(h.name);
    if (pid === h.pid) kept.push(`${h.name} (pid ${String(pid)})`);
    else {
      state.restartedHosts.add(h.name);
      warnings.push(
        pid === undefined
          ? `${h.name} (pid ${String(h.pid)}) is no longer running`
          : `${h.name} pid changed ${String(h.pid)} -> ${String(pid)}: it was restarted`,
      );
    }
  }
  return {
    detail: kept.length > 0 ? `unchanged: ${kept.join(", ")}` : "no host kept its pid",
    warnings,
  };
}

function adoptionOutcome(
  ctx: DeployContext,
  state: RunState,
  reports: ControllerReports | null,
  extra: string[],
): StepOutcome {
  const pids = compareHostPids(ctx, state);
  const warnings = [...extra, ...pids.warnings];
  for (const [name, actions] of reports?.actions ?? []) {
    if (actions.has("started") || actions.has("restarted")) {
      warnings.push(`the controller (re)started ${name}`);
    }
  }
  return ok(`controller running; ${pids.detail}`, warnings);
}

/** Without readable controller output: require the controller to stay up for a settle period. */
async function settleController(
  ctx: DeployContext,
  state: RunState,
  why: string,
): Promise<StepOutcome> {
  if (ctx.controller === null) return fail("no controller in agent-only mode");
  const deadline = ctx.deps.now() + ctx.timeouts.controllerSettleMs;
  for (;;) {
    if (!(await ctx.manager.isActive(ctx.controller))) {
      return fail(`${ctx.controller.name} is not active`);
    }
    if (ctx.signal.aborted) return fail(INTERRUPTED);
    if (ctx.deps.now() >= deadline) break;
    await ctx.deps.sleep(ctx.timeouts.pollMs, ctx.signal);
  }
  const settled = `${why}; checked that ${ctx.controller.name} stayed active for ${String(ctx.timeouts.controllerSettleMs / 1000)} s`;
  return adoptionOutcome(ctx, state, null, [settled]);
}

/** One look at the controller's output: a final outcome, or null to keep waiting. */
async function pollControllerOnce(
  ctx: DeployContext,
  state: RunState,
  expected: readonly string[],
  deadline: number,
): Promise<StepOutcome | null> {
  if (ctx.controller === null) return fail("no controller in agent-only mode");
  if (!(await ctx.manager.isActive(ctx.controller))) {
    return fail(`${ctx.controller.name} is not active`);
  }
  const text = await readControllerOutput(ctx, state);
  if (text === null) {
    return await settleController(ctx, state, "journalctl could not read the controller output");
  }
  const reports = parseControllerReports(text);
  const missing = missingAdoptions(reports, expected);
  if (reports.started && reports.passSeen && missing.length === 0) {
    return adoptionOutcome(ctx, state, reports, []);
  }
  if (reports.started && reports.passSeen) {
    const kept = erroredButKept(ctx, reports, missing);
    if (kept.names.length === missing.length) {
      return adoptionOutcome(ctx, state, reports, kept.warnings);
    }
  }
  if (ctx.deps.now() < deadline) return null;
  const what =
    missing.length > 0 ? `report ${missing.join(", ")} unchanged` : "complete a reconcile pass";
  const notes = missing.flatMap((name) => {
    const errored = reports.errors.get(name);
    return errored === undefined
      ? []
      : [`${name}: the controller reports it ${errored.action} with error=${errored.error}`];
  });
  return fail(
    `the controller did not ${what} within ${String(ctx.timeouts.controllerReportMs / 1000)} s`,
    notes,
  );
}

async function awaitController(ctx: DeployContext, state: RunState): Promise<StepOutcome> {
  if (ctx.controller === null) return fail("no controller in agent-only mode");
  const spawned = await awaitActive(ctx, ctx.controller, ctx.timeouts.controllerStartMs);
  if (!spawned.active) {
    if (ctx.signal.aborted) return fail(INTERRUPTED);
    return fail(
      inactiveDetail(ctx.controller.name, ctx.timeouts.controllerStartMs, spawned.lastState),
    );
  }
  if (ctx.controllerLog.kind === "none") {
    return await settleController(ctx, state, "controller output is not readable");
  }
  const expected = ctx.snapshot.filter((h) => h.reconciled).map((h) => h.name);
  const deadline = ctx.deps.now() + ctx.timeouts.controllerReportMs;
  for (;;) {
    const outcome = await pollControllerOnce(ctx, state, expected, deadline);
    if (outcome !== null) return outcome;
    if (ctx.signal.aborted) return fail(INTERRUPTED);
    await ctx.deps.sleep(ctx.timeouts.pollMs, ctx.signal);
  }
}

async function waitIdle(ctx: DeployContext, seconds: number): Promise<StepOutcome> {
  if (ctx.snapshot.length === 0) return ok("no managed model hosts");
  const deadline = ctx.deps.now() + seconds * 1000;
  let lastLogged = -Infinity;
  for (;;) {
    const states = await Promise.all(
      ctx.snapshot.map(async (h) => ({ name: h.name, state: await hostIdle(ctx.deps.httpGet, h) })),
    );
    const busy = states.filter((s) => s.state === "busy").map((s) => s.name);
    const unknown = states.filter((s) => s.state === "unknown").map((s) => s.name);
    const note = unknown.length > 0 ? ` (idle state unknown for ${unknown.join(", ")})` : "";
    if (busy.length === 0) return ok(`model hosts idle${note}`);
    if (ctx.deps.now() >= deadline) {
      return ok("model hosts busy", [
        `${busy.join(", ")} still busy after ${String(seconds)} s; restarting the agent anyway`,
      ]);
    }
    if (ctx.signal.aborted) return fail(INTERRUPTED);
    if (ctx.deps.now() - lastLogged >= 30_000) {
      ctx.deps.log(`llamactl update: waiting: ${busy.join(", ")} busy`);
      lastLogged = ctx.deps.now();
    }
    await ctx.deps.sleep(ctx.timeouts.idlePollMs, ctx.signal);
  }
}

/** Restarts the agent, re-checking first that the restart cannot kill an engine. */
async function restartAgent(ctx: DeployContext, state: RunState): Promise<StepOutcome> {
  const problem = await killModeRecheck(ctx, ctx.agent);
  if (problem !== null) return fail(`refusing to restart ${ctx.agent.name}: ${problem}`);
  const ownerHosts = ctx.deps.listPrivateOwnerHosts(ctx.agent.env);
  const refusal = ownerTransportRestartRefusal(ownerHosts);
  if (refusal !== null) {
    return {
      ...fail(`refusing to restart ${ctx.agent.name}: ${refusal}`),
      refusal: "private-owner-transport",
    };
  }
  state.agentRestartAttempted = true;
  const r = await ctx.manager.restart(ctx.agent);
  if (r.code !== 0) {
    return fail(
      `could not restart ${ctx.agent.name}: ${r.stderr.trim() || `exit ${String(r.code)}`}`,
    );
  }
  const healthy = await pollUntil(
    ctx,
    ctx.timeouts.agentHealthyMs,
    ctx.timeouts.pollMs,
    async () => await agentHealthy(ctx.deps.httpGet, ctx.agentEndpoint),
  );
  if (!healthy) {
    return fail(
      `agent ${ctx.agentEndpoint.url}/healthz not ok within ${String(ctx.timeouts.agentHealthyMs / 1000)} s`,
    );
  }
  return ok(`${ctx.agent.name} restarted, healthz ok`);
}

async function hostsNotReady(ctx: DeployContext, state: RunState): Promise<string[]> {
  const out: string[] = [];
  for (const h of ctx.snapshot) {
    // A host the controller restarted may still be loading its model.
    const timeout = state.restartedHosts.has(h.name)
      ? ctx.timeouts.restartedHostReadyMs
      : ctx.timeouts.hostReadyMs;
    const ready = await pollUntil(
      ctx,
      timeout,
      ctx.timeouts.pollMs,
      async () => await hostReady(ctx.deps.httpGet, h),
    );
    if (!ready) out.push(`${h.name} (${hostBaseUrl(h)})`);
  }
  return out;
}

/** Why the controller (when this run drives one) is not up in verify. */
async function verifyControllerProblems(ctx: DeployContext): Promise<string[]> {
  if (ctx.controller === null) return [];
  const spawned = await awaitActive(ctx, ctx.controller, ctx.timeouts.controllerStartMs);
  return spawned.active
    ? []
    : [inactiveDetail(ctx.controller.name, ctx.timeouts.controllerStartMs, spawned.lastState)];
}

/** Why the agent is not active and healthy in verify. */
async function verifyAgentProblems(ctx: DeployContext): Promise<string[]> {
  const spawned = await awaitActive(ctx, ctx.agent, ctx.timeouts.controllerStartMs);
  const healthy =
    spawned.active &&
    (await pollUntil(
      ctx,
      ctx.timeouts.agentHealthyMs,
      ctx.timeouts.pollMs,
      async () => await agentHealthy(ctx.deps.httpGet, ctx.agentEndpoint),
    ));
  if (healthy) return [];
  return [
    spawned.active
      ? `agent ${ctx.agent.name} is not healthy (${ctx.agentEndpoint.url}/healthz)`
      : inactiveDetail(ctx.agent.name, ctx.timeouts.controllerStartMs, spawned.lastState),
  ];
}

async function verify(ctx: DeployContext, state: RunState, sha: string): Promise<StepOutcome> {
  const problems: string[] = [];
  const head = await resolveCommit(ctx.git, "HEAD");
  if (head !== sha) {
    problems.push(`HEAD is ${head === null ? "unknown" : short(head)}, expected ${short(sha)}`);
  }
  problems.push(...(await verifyControllerProblems(ctx)));
  problems.push(...(await verifyAgentProblems(ctx)));
  const notReady = await hostsNotReady(ctx, state);
  if (notReady.length > 0) problems.push(`model hosts not ready: ${notReady.join(", ")}`);
  if (problems.length > 0) return fail(problems.join("; "));
  const negotiate = await negotiateOutcome(ctx.deps.httpGet, ctx.agentEndpoint);
  const hosts =
    ctx.snapshot.length > 0 ? `, ready: ${ctx.snapshot.map((h) => h.name).join(", ")}` : "";
  const rpc = negotiate === null ? "" : `, worker RPC negotiate: ${negotiate}`;
  const controllerNote = ctx.controller === null ? "" : "controller active, ";
  return ok(`HEAD ${short(sha)}, ${controllerNote}agent healthz ok${hosts}${rpc}`);
}

async function runStep(
  step: DeployStep,
  ctx: DeployContext,
  state: RunState,
): Promise<StepOutcome> {
  switch (step.kind) {
    case "lock":
      return await takeLock(ctx);
    case "unlock":
      return releaseLock(ctx);
    case "stop-controller":
      return await stopController(ctx);
    case "switch":
      return await switchCheckout(ctx, step.sha, step.mode);
    case "install":
      return await install(ctx);
    case "start-controller":
      return await startController(ctx, state);
    case "await-controller":
      return await awaitController(ctx, state);
    case "wait-idle":
      return await waitIdle(ctx, step.seconds);
    case "restart-agent":
      return await restartAgent(ctx, state);
    case "verify":
      return await verify(ctx, state, step.sha);
  }
}

/**
 * One step; an exception becomes a failed step, so a half-done procedure still
 * reaches the caller's rollback instead of leaving the controller stopped.
 */
async function runStepSafely(
  step: DeployStep,
  ctx: DeployContext,
  state: RunState,
): Promise<StepOutcome> {
  try {
    return await runStep(step, ctx, state);
  } catch (err) {
    return fail(`unexpected error: ${(err as Error).message}`);
  }
}

/** Run the steps in order, stopping at the first failure or at a signal. */
export async function runDeploy(
  steps: readonly DeployStep[],
  ctx: DeployContext,
): Promise<DeployOutcome> {
  const state: RunState = {
    agentRestartAttempted: false,
    logOffset: 0,
    errLogOffset: 0,
    startedAtMs: ctx.deps.now(),
    restartedHosts: new Set(),
  };
  const results: StepResult[] = [];
  for (const step of steps) {
    if (ctx.signal.aborted) {
      return {
        ok: false,
        results,
        agentRestartAttempted: state.agentRestartAttempted,
        interrupted: true,
      };
    }
    ctx.deps.log(`llamactl update: ${stepLabel(step, ctx)}`);
    const outcome = await runStepSafely(step, ctx, state);
    results.push({ step: step.kind, ...outcome });
    for (const w of outcome.warnings) ctx.deps.log(`llamactl update: WARNING: ${w}`);
    ctx.deps.log(`llamactl update:   ${outcome.ok ? "ok" : "FAILED"}: ${outcome.detail}`);
    if (!outcome.ok) {
      return {
        ok: false,
        results,
        agentRestartAttempted: state.agentRestartAttempted,
        interrupted: ctx.signal.aborted,
      };
    }
  }
  return {
    ok: true,
    results,
    agentRestartAttempted: state.agentRestartAttempted,
    interrupted: false,
  };
}

/**
 * The last line of defence on every exit path (failure, failed rollback,
 * exception, signal): if the controller is not running, start it, then drop
 * the heavy-job lock. Never throws. Null when the controller was running.
 */
export async function ensureControllerRunning(ctx: DeployContext): Promise<StepResult | null> {
  if (ctx.controller === null) {
    releaseLock(ctx);
    return null;
  }
  try {
    if (await ctx.manager.isActive(ctx.controller)) return null;
    // Only a spawn in progress is worth waiting out: an unloaded or finally
    // inactive unit never becomes active on its own, so start it at once.
    const state = await ctx.manager.state(ctx.controller);
    if (state !== null && SPAWNING_STATES.has(state)) {
      if ((await awaitActive(ctx, ctx.controller, ctx.timeouts.controllerStartMs)).active) {
        return null;
      }
    }
    ctx.deps.log(`llamactl update: ${ctx.controller.name} is not running; starting it`);
    const r = await ctx.manager.start(ctx.controller);
    const started =
      r.code === 0 ||
      (await awaitActive(ctx, ctx.controller, ctx.timeouts.controllerStartMs)).active;
    const detail = started
      ? `${ctx.controller.name} started`
      : `could not start ${ctx.controller.name}: ${r.stderr.trim() || `exit ${String(r.code)}`}`;
    ctx.deps.log(`llamactl update:   ${started ? "ok" : "FAILED"}: ${detail}`);
    return { step: "start-controller", ok: started, detail, warnings: [] };
  } catch (err) {
    const detail = `could not start ${ctx.controller.name}: ${(err as Error).message}`;
    return { step: "start-controller", ok: false, detail, warnings: [] };
  } finally {
    releaseLock(ctx);
  }
}
