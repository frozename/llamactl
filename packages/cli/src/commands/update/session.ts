// Everything `llamactl update` learns before it decides anything: the
// checkout, the services and the environment they run with, the managed model
// hosts, the agent, and whether this process runs inside a unit it would
// restart. Read-only apart from `git fetch`.
import { sourceRevision } from "@llamactl/core";
import { infraServices, workloadStore } from "@llamactl/remote";
import { join } from "node:path";

import type { UpdateFlags } from "./flags.js";

import { ownerTransportRestartRefusal, type UpdateDeps } from "./deps.js";
import {
  type CheckoutState,
  fetchArgs,
  type GitFn,
  makeGit,
  originGithubRepo,
  readCheckout,
  UpdateError,
} from "./git.js";
import { defaultUpdateHistoryPath } from "./history.js";
import {
  type AgentEndpoint,
  agentHealthy,
  hostBaseUrl,
  hostIdle,
  hostReady,
  type IdleState,
  resolveAgentEndpoint,
} from "./probes.js";
import { controllerLogSource, type LogSource, type SnapshotHost } from "./procedure.js";
import {
  ancestorPids,
  checkServiceMatch,
  DEFAULT_UNITS,
  enclosingService,
  killsChildren,
  LAUNCHD_AGENT_FALLBACK,
  makeServiceManager,
  parseCgroupPath,
  pickServiceManagerKind,
  runsCheckout,
  serviceBun,
  type ServiceInfo,
  type ServiceManager,
  type ServiceManagerKind,
  type ServiceRole,
  unitKillModeProblems,
} from "./services.js";

export interface HostStatus extends SnapshotHost {
  url: string;
  ready: boolean;
  idle: IdleState;
}

export interface ServicesState {
  kind: ServiceManagerKind | null;
  manager: ServiceManager | null;
  controller: ServiceInfo | null;
  agent: ServiceInfo | null;
  /** Reasons --apply/--rollback cannot drive these services. */
  problems: string[];
  warnings: string[];
}

export interface Session {
  deps: UpdateDeps;
  flags: UpdateFlags;
  repo: string;
  git: GitFn;
  checkout: CheckoutState;
  services: ServicesState;
  /** The updater's own settings: the process env over the controller unit's env. */
  settingEnv: NodeJS.ProcessEnv;
  /** llamactl state paths: the controller unit's env over the process env. */
  stateEnv: NodeJS.ProcessEnv;
  hosts: HostStatus[];
  agentEndpoint: AgentEndpoint | null;
  agentHealthy: boolean;
  bun: string;
  historyPath: string;
  heavyLock: string | null;
  ghRepo: string | null;
  controllerLog: LogSource;
  /** Name of the unit this process runs inside, when it is one the update restarts. */
  insideUnit: string | null;
  warnings: string[];
}

function nonEmpty(value: string | undefined): string | null {
  const v = value?.trim();
  return v === undefined || v === "" ? null : v;
}

function resolveRepo(flags: UpdateFlags, deps: UpdateDeps): string {
  if (flags.repo !== null) return flags.repo;
  const root = sourceRevision.findRepoRoot(deps.moduleDir, {
    existsFn: (p) => deps.fileSize(p) !== null,
  });
  if (root === null) {
    throw new UpdateError(
      "this llamactl is not running from a git checkout; `llamactl update` updates source installs only (pass --repo <checkout>)",
    );
  }
  return root;
}

function unitName(
  flags: UpdateFlags,
  deps: UpdateDeps,
  kind: ServiceManagerKind,
  role: ServiceRole,
): { name: string; explicit: boolean } {
  const flag = role === "controller" ? flags.controllerUnit : flags.agentUnit;
  const env = nonEmpty(
    deps.env[
      role === "controller" ? "LLAMACTL_UPDATE_CONTROLLER_UNIT" : "LLAMACTL_UPDATE_AGENT_UNIT"
    ],
  );
  const explicit = flag ?? env;
  return explicit !== null
    ? { name: explicit, explicit: true }
    : { name: DEFAULT_UNITS[kind][role], explicit: false };
}

const AGENT_ONLY_ACTIVE = "--agent-only: ";

const UNIT_HELP =
  "configure the units with --controller-unit/--agent-unit (or LLAMACTL_UPDATE_CONTROLLER_UNIT / LLAMACTL_UPDATE_AGENT_UNIT), or run the services as the default units: see docs/self-update.md";

/** Describe a role's unit, resolving `llamactl infra`'s fallback agent label on launchd. */
async function resolveUnit(
  manager: ServiceManager,
  flags: UpdateFlags,
  deps: UpdateDeps,
  kind: ServiceManagerKind,
  role: ServiceRole,
): Promise<ServiceInfo> {
  const { name, explicit } = unitName(flags, deps, kind, role);
  let info = await manager.describe(role, name, explicit);
  if (role === "agent" && kind === "launchd" && !explicit && !info.loaded) {
    const infraAgent = await manager.describe(role, LAUNCHD_AGENT_FALLBACK, false);
    if (infraAgent.loaded) info = infraAgent;
  }
  return info;
}

/**
 * Resolve the controller and agent into `state`, returning the controller's
 * name when agent-only mode dropped it (so a left-behind control-plane job is
 * not mistaken for one update forgot). In agent-only mode the controller unit
 * is still described (to refuse while it is active locally) but then dropped,
 * so every safety check that iterates the units covers only the agent.
 */
async function applyUnits(
  state: ServicesState,
  manager: ServiceManager,
  flags: UpdateFlags,
  deps: UpdateDeps,
  kind: ServiceManagerKind,
  repo: string,
): Promise<string | null> {
  let skippedControllerName: string | null = null;
  for (const role of ["controller", "agent"] as const) {
    const info = await resolveUnit(manager, flags, deps, kind, role);
    if (role === "controller" && flags.agentOnly) {
      skippedControllerName = info.name;
      if (info.loaded && info.active) {
        state.problems.push(
          `${AGENT_ONLY_ACTIVE}${info.name} is active on this node; agent-only mode is for nodes whose controller is handed to a central one (stop and disable it, or drop --agent-only)`,
        );
      }
      state.controller = null;
      continue;
    }
    state[role] = info;
    const match = checkServiceMatch(info, repo);
    state.problems.push(...match.problems);
    state.warnings.push(...match.warnings);
  }
  return skippedControllerName;
}

async function resolveServices(
  flags: UpdateFlags,
  deps: UpdateDeps,
  repo: string,
): Promise<ServicesState> {
  const state: ServicesState = {
    kind: null,
    manager: null,
    controller: null,
    agent: null,
    problems: [],
    warnings: [],
  };
  const kind = pickServiceManagerKind(flags.serviceManager, deps.platform);
  if (kind === null) {
    state.problems.push(
      `no supported service manager on ${deps.platform} (systemd --user on Linux, launchd on macOS)`,
    );
    return state;
  }
  state.kind = kind;
  const tool = kind === "systemd" ? "systemctl" : "launchctl";
  if (deps.which(tool) === null) {
    state.problems.push(`${tool} not found; cannot manage the llamactl services`);
    return state;
  }
  const manager = makeServiceManager(kind, deps.exec, deps.readFile, deps.uid, deps.env);
  state.manager = manager;
  const skippedControllerName = await applyUnits(state, manager, flags, deps, kind, repo);
  if (kind === "launchd") {
    state.warnings.push(
      ...(await leftBehindControlPlane(deps, manager, state, repo, skippedControllerName)),
    );
  }
  // The unit-naming help fits misconfigured units, not the agent-only refusal.
  if (state.problems.some((p) => !p.startsWith(AGENT_ONLY_ACTIVE))) state.problems.push(UNIT_HELP);
  return state;
}

/**
 * launchd control-plane jobs that run this checkout but are neither the
 * resolved controller nor agent: `llamactl update` leaves them running old
 * code, so it says so. Read-only; never stops, starts or restarts them.
 */
async function leftBehindControlPlane(
  deps: UpdateDeps,
  manager: ServiceManager,
  state: ServicesState,
  repo: string,
  skippedControllerName: string | null,
): Promise<string[]> {
  const resolved = new Set([state.controller?.name, state.agent?.name, skippedControllerName]);
  const warnings: string[] = [];
  for (const label of infraServices.CONTROL_PLANE_LABELS) {
    if (resolved.has(label)) continue;
    // The role only labels the record; only the command line matters here.
    const info = await manager.describe("agent", label, false);
    if (!info.loaded || !runsCheckout(info, repo)) continue;
    warnings.push(
      `${label} runs this checkout and llamactl update does not restart it; after --apply restart it with: llamactl infra restart-control-plane (or launchctl kickstart -k gui/${String(deps.uid)}/${label})`,
    );
  }
  return warnings;
}

async function snapshotHosts(deps: UpdateDeps, stateEnv: NodeJS.ProcessEnv): Promise<HostStatus[]> {
  const workloadsDir = workloadStore.defaultWorkloadsDir(stateEnv);
  return await Promise.all(
    deps.listManagedHosts(stateEnv).map(async (h) => ({
      ...h,
      reconciled: deps.fileSize(join(workloadsDir, `${h.name}.yaml`)) !== null,
      url: hostBaseUrl(h),
      ready: await hostReady(deps.httpGet, h),
      idle: await hostIdle(deps.httpGet, h),
    })),
  );
}

function loadedUnits(services: ServicesState): ServiceInfo[] {
  return [services.controller, services.agent].filter((u): u is ServiceInfo => u?.loaded === true);
}

/**
 * A unit stop or restart must not take a model host down. With a readable
 * cgroup, any process besides the unit's main one blocks a KillMode that kills
 * the cgroup; otherwise fall back to the hosts found through their pid files.
 * A loaded systemd unit with no readable KillMode is refused, matching the
 * stop-time `killModeRecheck`.
 */
function killModeProblems(
  deps: UpdateDeps,
  services: ServicesState,
  hosts: readonly HostStatus[],
): string[] {
  if (services.kind !== "systemd") return [];
  return loadedUnits(services).flatMap((unit) => {
    if (unit.killMode === null) {
      return [
        `${unit.name} reports no KillMode from systemd, so its KillMode/cgroup guard cannot be checked; re-run once \`systemctl --user show ${unit.name} -p KillMode\` answers, or set KillMode=process on the unit`,
      ];
    }
    return unitKillModeProblems(unit, hosts, deps.readFile);
  });
}

/**
 * #806 phase 4: a KillMode=mixed/control-group agent unit is engine-safe only
 * while the agent launches engines into their own systemd scopes. A unit whose
 * environment sets LLAMACTL_ENGINE_SCOPE=off spawns them directly inside its
 * cgroup instead, so its next stop or restart would kill them — and
 * `llamactl update` refuses at that point. Advisory: never a problem.
 */
function engineScopeKillModeWarnings(services: ServicesState): string[] {
  if (services.kind !== "systemd") return [];
  const agent = services.agent;
  if (agent?.loaded !== true || !killsChildren(agent)) return [];
  // Mirrors engineScopeOptIn in commands/agent.ts: exact, no trim, no case folding.
  if (agent.env["LLAMACTL_ENGINE_SCOPE"] !== "off") return [];
  return [
    `${agent.name} has KillMode=${String(agent.killMode)} but its environment sets LLAMACTL_ENGINE_SCOPE=off: engines it launches after this restart are direct spawns inside its cgroup, so its next stop or restart would kill them (and 'llamactl update' refuses then); drop LLAMACTL_ENGINE_SCOPE=off (unit, drop-in or EnvironmentFile) or set KillMode=process on the unit`,
  ];
}

/**
 * #806 phase 4: the same hazard when the unit itself says nothing and the
 * systemd user manager's environment is what disables engine scopes: a unit
 * inherits `LLAMACTL_ENGINE_SCOPE=off` from the manager unless it sets the
 * variable itself, since a unit-level `Environment=`/`EnvironmentFile=` value
 * overrides the manager's. Advisory like the unit-level warning: a manager
 * that will not answer stays silent, and the cgroup KillMode guard still
 * refuses at stop time.
 */
async function managerEnvEngineScopeWarnings(
  deps: UpdateDeps,
  services: ServicesState,
): Promise<string[]> {
  if (services.kind !== "systemd") return [];
  const agent = services.agent;
  if (agent?.loaded !== true || !killsChildren(agent)) return [];
  // The unit's own value (in either direction) wins over the manager's.
  if (Object.hasOwn(agent.env, "LLAMACTL_ENGINE_SCOPE")) return [];
  const shown = await deps.exec(["systemctl", "--user", "show-environment"], {
    timeoutMs: 10_000,
  });
  if (shown.code !== 0) return [];
  let value: string | null = null;
  for (const line of shown.stdout.split("\n")) {
    const entry = line.endsWith("\r") ? line.slice(0, -1) : line;
    const eq = entry.indexOf("=");
    if (eq <= 0 || !entry.startsWith("LLAMACTL_ENGINE_SCOPE=")) continue;
    value = entry.slice(eq + 1);
  }
  // Mirrors engineScopeOptIn in commands/agent.ts: exact, no trim, no case folding.
  if (value !== "off") return [];
  return [
    `${agent.name} has KillMode=${String(agent.killMode)} but the systemd user manager environment (systemctl --user show-environment) sets LLAMACTL_ENGINE_SCOPE=off, which the unit inherits: engines it launches after this restart are direct spawns inside its cgroup, so its next stop or restart would kill them (and 'llamactl update' refuses then); run systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE, set LLAMACTL_ENGINE_SCOPE in the unit, or set KillMode=process on the unit`,
  ];
}

/**
 * #806 phase 4: the controller runs local applies in-process and never uses
 * engine scopes, so KillMode=process is the only setting keeping its model
 * hosts alive across a stop; advisory, never a refusal.
 */
function controllerKillModeWarnings(services: ServicesState): string[] {
  if (services.kind !== "systemd") return [];
  const controller = services.controller;
  if (controller?.loaded !== true || !killsChildren(controller)) return [];
  return [
    `${controller.name} has KillMode=${String(controller.killMode)}, but the controller never launches model hosts in their own systemd scopes: every host it starts after this restart lives in its cgroup, so its next stop or restart would kill them (and 'llamactl update' refuses then); set KillMode=process on the unit`,
  ];
}

/** A unit whose main process is a model host is the wrong unit (e.g. a misnamed one). */
function hostUnitProblems(services: ServicesState, hosts: readonly HostStatus[]): string[] {
  return loadedUnits(services).flatMap((unit) => {
    const host = hosts.find((h) => h.pid === unit.pid);
    return host === undefined
      ? []
      : [
          `${unit.name}'s main process (pid ${String(host.pid)}) is model host ${host.name}; refusing to stop or restart it`,
        ];
  });
}

/** Manifests but no running hosts usually means the runtime dir is not the services'. */
function missingHostsWarning(
  deps: UpdateDeps,
  stateEnv: NodeJS.ProcessEnv,
  hosts: readonly HostStatus[],
): string[] {
  if (hosts.length > 0) return [];
  const dir = workloadStore.defaultWorkloadsDir(stateEnv);
  const manifests = (deps.listDir(dir) ?? []).filter(
    (f) => f.endsWith(".yaml") && !f.startsWith("."),
  );
  if (manifests.length === 0) return [];
  return [
    `${String(manifests.length)} workload manifest(s) in ${dir} but no running managed model host was found; if hosts are running, the runtime dir differs from the services' (check LOCAL_AI_RUNTIME_DIR)`,
  ];
}

async function findInsideUnit(deps: UpdateDeps, services: ServicesState): Promise<string | null> {
  const units = loadedUnits(services);
  if (units.length === 0) return null;
  if (services.kind === "systemd") {
    return (
      enclosingService(parseCgroupPath(deps.readFile("/proc/self/cgroup") ?? ""), units)?.name ??
      null
    );
  }
  const ancestors = new Set([deps.pid, ...(await ancestorPids(deps.exec, deps.pid))]);
  return units.find((u) => u.pid !== null && ancestors.has(u.pid))?.name ?? null;
}

export async function openSession(flags: UpdateFlags, deps: UpdateDeps): Promise<Session> {
  const repo = resolveRepo(flags, deps);
  const git = makeGit(deps.exec, repo);
  const warnings: string[] = [];
  const fetched = await git(fetchArgs(flags.ref));
  if (fetched.code !== 0) {
    warnings.push(
      `git fetch failed (${fetched.stderr.trim()}); using the local remote-tracking refs`,
    );
  }
  const checkout = await readCheckout(git);
  const services = await resolveServices(flags, deps, repo);
  const managerEnv = flags.agentOnly
    ? (services.agent?.env ?? {})
    : (services.controller?.env ?? {});
  const settingEnv = { ...managerEnv, ...deps.env };
  const stateEnv = { ...deps.env, ...managerEnv };
  const hosts = await snapshotHosts(deps, stateEnv);
  if (services.agent?.loaded === true) {
    const ownerHosts = deps.listPrivateOwnerHosts(services.agent.env);
    const refusal = ownerTransportRestartRefusal(ownerHosts);
    if (refusal !== null) services.problems.push(refusal);
  }
  services.problems.push(
    ...killModeProblems(deps, services, hosts),
    ...hostUnitProblems(services, hosts),
  );
  const agentEndpoint =
    services.agent?.loaded !== true
      ? null
      : resolveAgentEndpoint({
          override: nonEmpty(settingEnv["LLAMACTL_UPDATE_AGENT_URL"]),
          argv: services.agent.argv,
          env: { ...deps.env, ...services.agent.env },
          readFile: deps.readFile,
        });
  const managerScopeWarnings = await managerEnvEngineScopeWarnings(deps, services);
  const bun =
    [services.controller, services.agent]
      .map((u) => (u === null ? null : serviceBun(u, repo)))
      .find((b) => b !== null) ?? deps.execPath;
  return {
    deps,
    flags,
    repo,
    git,
    checkout,
    services,
    settingEnv,
    stateEnv,
    hosts,
    agentEndpoint,
    agentHealthy: agentEndpoint !== null && (await agentHealthy(deps.httpGet, agentEndpoint)),
    bun,
    historyPath: defaultUpdateHistoryPath({
      ...stateEnv,
      LLAMACTL_UPDATE_HISTORY: settingEnv["LLAMACTL_UPDATE_HISTORY"],
    }),
    heavyLock: nonEmpty(settingEnv["LLAMACTL_UPDATE_HEAVY_LOCK"]),
    ghRepo: nonEmpty(settingEnv["LLAMACTL_UPDATE_GH_REPO"]) ?? (await originGithubRepo(git)),
    controllerLog:
      services.controller === null
        ? { kind: "none" }
        : controllerLogSource(
            services.controller,
            nonEmpty(settingEnv["LLAMACTL_UPDATE_CONTROLLER_LOG"]),
          ),
    insideUnit: await findInsideUnit(deps, services),
    warnings: [
      ...warnings,
      ...services.warnings,
      ...missingHostsWarning(deps, stateEnv, hosts),
      ...engineScopeKillModeWarnings(services),
      ...managerScopeWarnings,
      ...controllerKillModeWarnings(services),
    ],
  };
}

/** Pre-update health that --apply requires: both services up and every managed host ready. */
export function healthProblems(s: Session): string[] {
  const problems: string[] = [];
  const { controller, agent } = s.services;
  for (const unit of [controller, agent]) {
    if (unit?.loaded === true && !unit.active) {
      problems.push(
        unit.role === "controller"
          ? `${unit.name} is not active (if this worker node's controller is handed to a central one, rerun with --agent-only)`
          : `${unit.name} is not active`,
      );
    }
  }
  if (s.agentEndpoint !== null && !s.agentHealthy) {
    problems.push(`agent ${s.agentEndpoint.url}/healthz is not ok`);
  }
  for (const h of s.hosts) {
    if (!h.ready) problems.push(`model host ${h.name} (${h.url}) is not ready`);
  }
  return problems;
}
