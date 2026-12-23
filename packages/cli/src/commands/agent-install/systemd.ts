import { userInfo } from "node:os";
import { dirname, join } from "node:path";

import {
  DEFAULT_UNITS,
  expandSpecifiers,
  isIgnoredUnitLine,
  parseEnvFile,
  parseEnvironmentAssignments,
  parseSystemctlShow,
  readCgroupProcs,
  unitFileLogicalLines,
} from "../update/services.js";
import {
  type BinarySource,
  buildPlistEnv,
  defaultAgentDir,
  defaultDeps,
  type InstallLaunchdDeps,
  resolveBinary,
} from "./index.js";
import { buildSystemdUnit, type BuildSystemdUnitOptions } from "./systemd-template.js";

/**
 * `llamactl agent install-systemd` — the Linux counterpart to
 * install-launchd: resolve an agent binary, render a systemd unit via
 * systemd-template.ts, write it, enable + restart it via systemctl, and
 * poll for a healthy MainPID. Same --key=value grammar and dependency
 * injection surface as install-launchd.
 */

export const INSTALL_SYSTEMD_USAGE = `Usage: llamactl agent install-systemd [flags]

Install the agent as a systemd user unit (scope=user) or system unit
(scope=system) on Linux, starting from either a fetched release binary,
a local bun build --compile, or a caller-supplied path.

Flags (all --key=value):
  --kill-mode=process|mixed    default: process (keep engines alive across restart)
                                mixed has systemd kill every other process in
                                the agent cgroup on stop or restart, so it is
                                refused with --scope=system, with
                                LLAMACTL_ENGINE_SCOPE=off (from --env, an
                                --env-file, a drop-in or the systemd user
                                manager environment), when the agent cgroup
                                holds a process besides the main one, when a
                                drop-in EnvironmentFile= uses a systemd
                                specifier it cannot resolve (only %U, %h, %u,
                                %t, %i, %I and %% are supported), or when a
                                drop-in, the systemd user manager environment
                                or the agent cgroup cannot be read. An
                                unreadable --env-file or drop-in
                                EnvironmentFile= (with or without a leading
                                "-") is skipped, not refused. --dry-run skips
                                the drop-in, manager environment and cgroup
                                checks. Once the checks pass, both --dry-run
                                and live installs warn unless
                                LLAMACTL_ENGINE_SCOPE is exactly "require"; add
                                --env=LLAMACTL_ENGINE_SCOPE=require to refuse
                                unscoped engine launches instead.
  --scope=user|system          default: user
  --binary=<path>              use an existing binary at this path
  --from-release=<tag>         fetch from GitHub Release vX.Y.Z
  --from-source                build locally via artifacts build-agent
  --install-path=<path>        target install path (absolute)
                                default: $HOME/.local/bin/llamactl-agent (user)
                                         /usr/local/bin/llamactl-agent (system)
  --dir=<path>                 agent data dir, absolute (passed to \`agent serve --dir=\`)
                                default: $DEV_STORAGE/agent/<node-name-or-hostname>
  --bind=<host>                address passed to \`agent serve --bind=\`
                                default: bindHost from agent.yaml (127.0.0.1)
  --port=<n>                   port passed to \`agent serve --port=\` (1-65535)
                                default: port from agent.yaml
  --log-dir=<path>             stdout/stderr log dir, absolute
                                default: systemd journal
  --env=KEY=VAL                additional env vars for the unit;
                                repeatable: --env=HF_HOME=/foo --env=DEV_STORAGE=/bar.
                                *_BEARER, *_TOKEN, *_SECRET and *_KEY keys are
                                rejected; keep secrets in a 0600 file instead.
  --env-file=<path>            EnvironmentFile= path (absolute); repeatable
  --repo=<owner/repo>          for --from-release; default: frozename/llamactl
  --dry-run                    print unit + systemctl plan; no disk writes
  --force                      overwrite existing unit file + binary

--binary / --from-release / --from-source are mutually exclusive. If
none is given, --from-source is assumed.

User-scope units stop at logout unless lingering is enabled:
  loginctl enable-linger $(whoami)
`;

// -----------------------------------------------------------------------------
// Flag parsing
// -----------------------------------------------------------------------------

export interface InstallSystemdFlags {
  scope: "user" | "system";
  source: BinarySource;
  killMode: "process" | "mixed";
  /** Undefined → resolved per-scope at run time ($HOME/.local/bin vs /usr/local/bin). */
  installPath: string | undefined;
  dir: string | undefined;
  bind: string | undefined;
  port: number | undefined;
  logDir: string | undefined;
  envOverrides: Record<string, string>;
  envFiles: string[];
  repo: string;
  dryRun: boolean;
  force: boolean;
}

interface InstallSystemdFlagState {
  scope: "user" | "system";
  killMode: "process" | "mixed";
  binaryPath: string | undefined;
  releaseTag: string | undefined;
  fromSource: boolean;
  installPath: string | undefined;
  dir: string | undefined;
  bind: string | undefined;
  port: number | undefined;
  logDir: string | undefined;
  envOverrides: Record<string, string>;
  envFiles: string[];
  repo: string;
  dryRun: boolean;
  force: boolean;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Newlines in unit values would let a flag smuggle directives into the
// unit file. Reject them at the parser so nothing is copied or written
// before buildSystemdUnit's throw would fire.
function rejectNewline(flag: string, v: string): { error: string } | null {
  if (/\n|\r/.test(v)) {
    return { error: `agent install-systemd: ${flag} must not contain newline characters` };
  }
  return null;
}

function requireAbsolutePath(flag: string, v: string): { error: string } | null {
  const newline = rejectNewline(flag, v);
  if (newline) return newline;
  if (!v.startsWith("/")) {
    return { error: `agent install-systemd: ${flag} must be an absolute path (got ${v})` };
  }
  return null;
}

function applySystemdEnvFlag(v: string, state: InstallSystemdFlagState): { error: string } | null {
  const eq = v.indexOf("=");
  if (eq <= 0) {
    return { error: `agent install-systemd: --env must be KEY=VAL (got ${v})` };
  }
  const key = v.slice(0, eq);
  if (!ENV_KEY_RE.test(key)) {
    return {
      error: `agent install-systemd: invalid --env key "${key}" (expected [A-Za-z_][A-Za-z0-9_]*)`,
    };
  }
  // #289, mirrors install-launchd applyEnvFlag: a unit file is
  // world-readable, so secrets belong in a 0600 file. Never echo the value.
  if (/_(?:BEARER|TOKEN|SECRET|KEY)$/i.test(key)) {
    return {
      error:
        `agent install-systemd: refusing to write secret-looking env key ${key} into the unit; ` +
        "put the token in a 0600 file in the agent dir (<dir>/tunnel-bearer or " +
        "<dir>/tunnel-central-bearer) instead",
    };
  }
  const newline = rejectNewline("--env value", v.slice(eq + 1));
  if (newline) return newline;
  state.envOverrides[key] = v.slice(eq + 1);
  return null;
}

function applySystemdPortFlag(v: string, state: InstallSystemdFlagState): { error: string } | null {
  if (!/^\d+$/.test(v)) {
    return { error: `agent install-systemd: --port must be an integer 1-65535 (got ${v})` };
  }
  const n = Number.parseInt(v, 10);
  if (n < 1 || n > 65535) {
    return { error: `agent install-systemd: --port must be an integer 1-65535 (got ${v})` };
  }
  state.port = n;
  return null;
}

function applySystemdSourceOrPathFlag(
  k: string,
  v: string,
  state: InstallSystemdFlagState,
): { error: string } | null {
  switch (k) {
    case "--binary":
      state.binaryPath = v;
      return null;
    case "--from-release":
      if (v.length === 0) {
        return { error: "agent install-systemd: --from-release requires a tag (e.g. v0.4.0)" };
      }
      state.releaseTag = v;
      return null;
    case "--install-path": {
      const err = requireAbsolutePath("--install-path", v);
      if (err) return err;
      state.installPath = v;
      return null;
    }
    case "--dir": {
      const err = requireAbsolutePath("--dir", v);
      if (err) return err;
      state.dir = v;
      return null;
    }
    case "--log-dir": {
      const err = requireAbsolutePath("--log-dir", v);
      if (err) return err;
      state.logDir = v;
      return null;
    }
    default:
      return { error: `agent install-systemd: unknown flag ${k}` };
  }
}

function applySystemdKeyValueFlag(
  k: string,
  v: string,
  state: InstallSystemdFlagState,
): { error: string } | null {
  switch (k) {
    case "--scope":
      if (v !== "user" && v !== "system") {
        return { error: `agent install-systemd: --scope must be user|system (got ${v})` };
      }
      state.scope = v;
      return null;
    case "--kill-mode":
      if (v !== "process" && v !== "mixed") {
        return { error: `agent install-systemd: --kill-mode must be process|mixed (got ${v})` };
      }
      state.killMode = v;
      return null;
    case "--bind": {
      const newline = rejectNewline("--bind", v);
      if (newline) return newline;
      state.bind = v;
      return null;
    }
    case "--port":
      return applySystemdPortFlag(v, state);
    case "--env":
      return applySystemdEnvFlag(v, state);
    case "--env-file": {
      const err = requireAbsolutePath("--env-file", v);
      if (err) return err;
      state.envFiles.push(v);
      return null;
    }
    case "--repo":
      state.repo = v;
      return null;
    default:
      return applySystemdSourceOrPathFlag(k, v, state);
  }
}

function applySystemdArg(arg: string, state: InstallSystemdFlagState): { error: string } | null {
  if (arg === "--help" || arg === "-h") {
    return { error: "__help" };
  }
  if (arg === "--dry-run") {
    state.dryRun = true;
    return null;
  }
  if (arg === "--force") {
    state.force = true;
    return null;
  }
  if (arg === "--from-source") {
    state.fromSource = true;
    return null;
  }
  const [k, v] = splitFlag(arg);
  if (v === undefined) {
    return {
      error: `agent install-systemd: flag must be --key=value (or a known bare flag): ${arg}`,
    };
  }
  return applySystemdKeyValueFlag(k, v, state);
}

function resolveSystemdBinarySource(
  state: InstallSystemdFlagState,
): BinarySource | { error: string } {
  const sourceFlags = [
    state.binaryPath !== undefined ? "binary" : null,
    state.releaseTag !== undefined ? "release" : null,
    state.fromSource ? "source" : null,
  ].filter((x): x is string => x !== null);
  if (sourceFlags.length > 1) {
    return {
      error:
        "agent install-systemd: --binary, --from-release, --from-source are mutually exclusive " +
        `(got: ${sourceFlags.join(", ")})`,
    };
  }
  if (state.binaryPath !== undefined) {
    return { kind: "binary", path: state.binaryPath };
  }
  if (state.releaseTag !== undefined) {
    return { kind: "release", tag: state.releaseTag };
  }
  return { kind: "source" };
}

function splitFlag(arg: string): [string, string | undefined] {
  const eq = arg.indexOf("=");
  if (eq < 0) return [arg, undefined];
  return [arg.slice(0, eq), arg.slice(eq + 1)];
}

export function parseInstallSystemdFlags(argv: string[]): InstallSystemdFlags | { error: string } {
  const state: InstallSystemdFlagState = {
    scope: "user",
    killMode: "process",
    binaryPath: undefined,
    releaseTag: undefined,
    fromSource: false,
    installPath: undefined,
    dir: undefined,
    bind: undefined,
    port: undefined,
    logDir: undefined,
    envOverrides: {},
    envFiles: [],
    repo: "frozename/llamactl",
    dryRun: false,
    force: false,
  };

  for (const arg of argv) {
    const err = applySystemdArg(arg, state);
    if (err) return err;
  }

  const source = resolveSystemdBinarySource(state);
  if ("error" in source) return source;

  // #806 phase 4: --kill-mode=mixed is unsafe when the unit's cgroup
  // holds other processes (engines in mixed scope or direct-spawn fallback).
  if (state.killMode === "mixed") {
    if (state.scope === "system") {
      return {
        error:
          "agent install-systemd: --kill-mode=mixed is incompatible with --scope=system; " +
          "a system unit has no user bus, so engines fall back to a direct spawn inside the " +
          "agent cgroup, and the unit's stop would kill them",
      };
    }
    if (state.envOverrides["LLAMACTL_ENGINE_SCOPE"] === "off") {
      return {
        error:
          "agent install-systemd: --kill-mode=mixed is incompatible with " +
          "LLAMACTL_ENGINE_SCOPE=off; engines fall back to a direct spawn inside the agent " +
          "cgroup, and the unit's stop would kill them",
      };
    }
  }

  return {
    scope: state.scope,
    killMode: state.killMode,
    source,
    installPath: state.installPath,
    dir: state.dir,
    bind: state.bind,
    port: state.port,
    logDir: state.logDir,
    envOverrides: state.envOverrides,
    envFiles: state.envFiles,
    repo: state.repo,
    dryRun: state.dryRun,
    force: state.force,
  };
}

// -----------------------------------------------------------------------------
// Targets + preconditions
// -----------------------------------------------------------------------------

interface InstallSystemdTargets {
  unitName: string;
  unitPath: string;
  installPath: string;
  dirArg: string;
}

function resolveSystemdTargets(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
): InstallSystemdTargets {
  const homeDir = deps.env["HOME"] ?? "";
  const unitName = DEFAULT_UNITS.systemd.agent;
  const unitPath =
    parsed.scope === "system"
      ? join("/etc/systemd/system", unitName)
      : join(homeDir, ".config", "systemd", "user", unitName);
  const installPath =
    parsed.installPath ??
    (parsed.scope === "system"
      ? "/usr/local/bin/llamactl-agent"
      : join(homeDir, ".local", "bin", "llamactl-agent"));
  const dirArg = parsed.dir ?? defaultAgentDir(deps, homeDir);
  return { unitName, unitPath, installPath, dirArg };
}

function checkSystemdPreconditions(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
): number | null {
  if (parsed.scope === "system" && deps.getuid() !== 0) {
    deps.stderr("agent install-systemd: --scope=system requires root. Re-run with sudo.\n");
    return 1;
  }
  // install-systemd is Linux-only — systemctl doesn't exist elsewhere.
  // Allow --dry-run on any platform so operators can preview from macOS
  // workstations, mirroring install-launchd's inverse behaviour.
  if (deps.platform !== "linux" && !parsed.dryRun) {
    deps.stderr(
      `agent install-systemd: only supported on Linux (got platform=${deps.platform}). ` +
        `Run with --dry-run to preview the unit on other platforms.\n`,
    );
    return 1;
  }
  return null;
}

function systemdUser(deps: InstallLaunchdDeps): string {
  const fromEnv = deps.env["USER"];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  try {
    return userInfo().username;
  } catch {
    return "nobody";
  }
}

function isLoopbackBind(bind: string): boolean {
  return bind === "localhost" || bind === "::1" || bind === "[::1]" || bind.startsWith("127.");
}

// Without --bind, `agent serve` falls back to bindHost from agent.yaml,
// which defaults to 127.0.0.1 — warn in both dry-run and live runs so
// plans get corrected before a node is deployed unreachable.
function warnIfLoopbackBind(deps: InstallLaunchdDeps, bind: string | undefined): void {
  if (bind !== undefined && !isLoopbackBind(bind)) return;
  const cause =
    bind === undefined
      ? "--bind is omitted, so agent serve uses bindHost from agent.yaml (default 127.0.0.1)"
      : `--bind=${bind} is a loopback address`;
  deps.stderr(
    `agent install-systemd: warning: ${cause}; the agent stays on loopback and other ` +
      `fleet nodes cannot reach it. Pass --bind=<addr> to expose it.\n`,
  );
}

// #806 phase 4: when killMode is "mixed", refuse to install if the existing
// unit's cgroup holds processes other than the agent itself. The guard runs
// whenever the unit is loaded and has a ControlGroup, whatever its
// ActiveState: after a KillMode=process stop or crash the unit can be
// inactive, activating or auto-restarting with MainPID=0 while engines
// still sit in its cgroup.
//
// #806: the guard runs twice, because a model engine can join the cgroup
// while the binary is being resolved (a release fetch or a bun build
// --compile takes seconds) and the restart that follows daemon-reload then
// runs under the new KillMode=mixed. The second check happens right before
// the unit file is written and fails closed: a unit that was loaded at the
// first check but cannot be re-read has an unconfirmed guard, so it is
// refused.
type KillModeUnitState = { loaded: false } | { loaded: true; cgroup: string; mainPid: number };

function readKillModeUnit(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  targets: InstallSystemdTargets,
): KillModeUnitState {
  const res = deps.spawnSync(
    "systemctl",
    [
      ...systemdCtlArgs(parsed.scope),
      "show",
      "-p",
      "LoadState",
      "-p",
      "ActiveState",
      "-p",
      "MainPID",
      "-p",
      "ControlGroup",
      targets.unitName,
    ],
    {
      encoding: "utf8",
    },
  );
  const props = parseSystemctlShow(res.stdout);
  const cgroup = props["ControlGroup"];
  if (res.status !== 0 || props["LoadState"] !== "loaded" || !cgroup) {
    return { loaded: false };
  }
  return { loaded: true, cgroup, mainPid: Number.parseInt(props["MainPID"] ?? "", 10) };
}

// Wrap readFile in try/catch; the caller fails closed on null (cgroup.procs
// unreadable).
function cgroupReadFile(deps: InstallLaunchdDeps): (path: string) => string | null {
  return (path) => {
    try {
      return deps.fs.readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };
}

/** The mixed-mode rule: an unreadable cgroup, or any pid that is not MainPID. */
function cgroupGuardProblem(
  unitName: string,
  cgroup: string,
  mainPid: number,
  readFile: (path: string) => string | null,
): string | null {
  const procs = readCgroupProcs(cgroup, readFile);
  if (procs === null) {
    return `refusing --kill-mode=mixed: cannot read ${unitName}'s cgroup.procs (${cgroup}); keep --kill-mode=process`;
  }
  const others = mainPid > 0 ? procs.filter((p) => p !== mainPid) : procs;
  if (others.length > 0) {
    return `refusing --kill-mode=mixed: ${unitName} has ${String(others.length)} other process(es) in its cgroup (pid ${others.join(", ")}): the restart would kill them; keep --kill-mode=process until no engine runs in the agent cgroup`;
  }
  return null;
}

/**
 * First-pass cgroup guard. Reports whether the unit was loaded with a
 * ControlGroup so the pre-write re-check knows a vanished unit is a
 * failure rather than an absence.
 */
function checkKillModeCgroup(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  targets: InstallSystemdTargets,
): { problem: string | null; loaded: boolean } {
  if (parsed.killMode !== "mixed") return { problem: null, loaded: false };
  const unit = readKillModeUnit(deps, parsed, targets);
  if (!unit.loaded) return { problem: null, loaded: false };
  return {
    problem: cgroupGuardProblem(targets.unitName, unit.cgroup, unit.mainPid, cgroupReadFile(deps)),
    loaded: true,
  };
}

/** Same rule from fresh unit state; a unit loaded at the first check must stay readable. */
function checkKillModeCgroupRecheck(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  targets: InstallSystemdTargets,
  loadedAtFirstCheck: boolean,
): string | null {
  if (parsed.killMode !== "mixed") return null;
  const unit = readKillModeUnit(deps, parsed, targets);
  if (!unit.loaded) {
    if (!loadedAtFirstCheck) return null;
    return (
      `refusing --kill-mode=mixed: could not re-read ${targets.unitName} from systemd ` +
      "(it was loaded at the first check), so its cgroup guard cannot be confirmed; " +
      "keep --kill-mode=process"
    );
  }
  return cgroupGuardProblem(targets.unitName, unit.cgroup, unit.mainPid, cgroupReadFile(deps));
}

interface KillModeDropIn {
  path: string;
  text: string;
}

type KillModeDropInsResult =
  | { ok: true; dropIns: KillModeDropIn[] }
  | { ok: false; problem: string };

// #806 phase 4: a reinstall rewrites only the main unit, so drop-ins keep applying.
function readKillModeDropIns(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  targets: InstallSystemdTargets,
): KillModeDropInsResult {
  const res = deps.spawnSync(
    "systemctl",
    [
      ...systemdCtlArgs(parsed.scope),
      "show",
      "-p",
      "LoadState",
      "-p",
      "DropInPaths",
      targets.unitName,
    ],
    { encoding: "utf8" },
  );
  const props = parseSystemctlShow(res.stdout);
  if (res.status !== 0 || props["LoadState"] !== "loaded") {
    return { ok: true, dropIns: [] };
  }
  const paths = (props["DropInPaths"] ?? "").split(/\s+/).filter((path) => path !== "");
  const dropIns: KillModeDropIn[] = [];
  for (const path of paths) {
    try {
      dropIns.push({ path, text: deps.fs.readFileSync(path, "utf8") });
    } catch {
      return {
        ok: false,
        problem:
          `refusing --kill-mode=mixed: cannot read drop-in ${path} listed by systemd; ` +
          "keep --kill-mode=process",
      };
    }
  }
  return { ok: true, dropIns };
}

type ManagerEngineScopeResult =
  | { ok: true; value: string | undefined }
  | { ok: false; problem: string };

// #806: the user manager environment reaches the agent even when no unit setting mentions it.
function readManagerEngineScope(
  deps: InstallLaunchdDeps,
  _parsed: InstallSystemdFlags,
): ManagerEngineScopeResult {
  const res: SpawnProbeResult = deps.spawnSync("systemctl", ["--user", "show-environment"], {
    encoding: "utf8",
  });
  if ((res.error !== null && res.error !== undefined) || res.status !== 0) {
    const detail = firstPresent(res.stderr, res.stdout, res.error?.message);
    return {
      ok: false,
      problem:
        "refusing --kill-mode=mixed: cannot read the systemd user manager environment " +
        `(systemctl --user show-environment failed: ${detail}); keep --kill-mode=process`,
    };
  }
  const props = parseSystemctlShow(res.stdout ?? "");
  return { ok: true, value: props["LLAMACTL_ENGINE_SCOPE"] };
}

interface DropInServiceSettings {
  environmentValues: string[];
  environmentFileValues: string[];
}

/** systemd.syntax(7): whitespace immediately before or after the "=" is ignored. */
function splitUnitAssignment(line: string): { key: string; value: string } | null {
  const eq = line.indexOf("=");
  if (eq < 0) return null;
  return { key: line.slice(0, eq).trimEnd(), value: line.slice(eq + 1).trim() };
}

function addDropInServiceSetting(settings: DropInServiceSettings, line: string): void {
  const assignment = splitUnitAssignment(line);
  if (assignment === null) return;
  if (assignment.key === "Environment") settings.environmentValues.push(assignment.value);
  if (assignment.key === "EnvironmentFile") settings.environmentFileValues.push(assignment.value);
}

function parseDropInServiceSettings(text: string): DropInServiceSettings {
  const settings: DropInServiceSettings = { environmentValues: [], environmentFileValues: [] };
  let inService = false;
  for (const raw of unitFileLogicalLines(text)) {
    const line = raw.trim();
    if (isIgnoredUnitLine(line)) continue;
    if (/^\[[^\]]+\]$/.test(line)) {
      inService = line === "[Service]";
      continue;
    }
    if (inService) addDropInServiceSetting(settings, line);
  }
  return settings;
}

type EngineScopeSource =
  | { kind: "env-flag" }
  | { kind: "manager-environment" }
  | { kind: "env-file"; path: string }
  | { kind: "drop-in-environment"; path: string }
  | { kind: "drop-in-environment-file"; file: string; dropInPath: string };

interface EngineScopeSetting {
  value: string;
  source: EngineScopeSource;
}

type KillModeEnvironmentFile =
  | { kind: "env-file"; path: string }
  | { kind: "drop-in"; path: string; dropInPath: string };

type SpecifierExpandedEnvironmentFiles =
  | { ok: true; files: KillModeEnvironmentFile[] }
  | { ok: false; raw: string; dropInPath: string };

function dropInSpecifiers(deps: InstallLaunchdDeps): Record<string, string> {
  const specifiers: Record<string, string> = { U: String(deps.getuid()), i: "", I: "" };
  if (deps.env["HOME"] !== undefined) specifiers["h"] = deps.env["HOME"];
  if (deps.env["USER"] !== undefined) specifiers["u"] = deps.env["USER"];
  if (deps.env["XDG_RUNTIME_DIR"] !== undefined) specifiers["t"] = deps.env["XDG_RUNTIME_DIR"];
  return specifiers;
}

function expandDropInEnvironmentFiles(
  files: KillModeEnvironmentFile[],
  specifiers: Record<string, string>,
): SpecifierExpandedEnvironmentFiles {
  const expanded: KillModeEnvironmentFile[] = [];
  for (const entry of files) {
    if (entry.kind === "env-file") {
      expanded.push(entry);
      continue;
    }
    const path = expandSpecifiers(entry.path, specifiers);
    if (path === null) {
      return { ok: false, raw: entry.path, dropInPath: entry.dropInPath };
    }
    expanded.push({ kind: "drop-in", path, dropInPath: entry.dropInPath });
  }
  return { ok: true, files: expanded };
}

function unresolvedEnvironmentFileRefusal(raw: string, dropInPath: string): string {
  return (
    `refusing --kill-mode=mixed: cannot resolve the systemd specifiers in EnvironmentFile ${raw} ` +
    `from drop-in ${dropInPath}; keep --kill-mode=process`
  );
}

function engineScopeRefusal(source: EngineScopeSource): string | null {
  const suffix =
    "engines fall back to a direct spawn inside the agent cgroup, and the unit's stop would kill them";
  if (source.kind === "manager-environment") {
    return (
      "--kill-mode=mixed is incompatible with LLAMACTL_ENGINE_SCOPE=off " +
      "(set in the systemd user manager environment; see systemctl --user show-environment); " +
      `${suffix}; clear it with systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE`
    );
  }
  if (source.kind === "env-file") {
    return (
      `--kill-mode=mixed is incompatible with LLAMACTL_ENGINE_SCOPE=off (set by --env-file ${source.path}); ` +
      suffix
    );
  }
  if (source.kind === "drop-in-environment") {
    return (
      `--kill-mode=mixed is incompatible with LLAMACTL_ENGINE_SCOPE=off (set by drop-in ${source.path}); ` +
      suffix
    );
  }
  if (source.kind === "drop-in-environment-file") {
    return (
      `--kill-mode=mixed is incompatible with LLAMACTL_ENGINE_SCOPE=off ` +
      `(set by EnvironmentFile ${source.file} from drop-in ${source.dropInPath}); ` +
      suffix
    );
  }
  return null;
}

const ENGINE_SCOPE_KEY = "LLAMACTL_ENGINE_SCOPE";

interface ParsedKillModeDropIn {
  path: string;
  settings: DropInServiceSettings;
}

/** One drop-in Environment= value: empty resets the list, otherwise a later assignment wins. */
function applyDropInEnvironmentValue(
  scope: EngineScopeSetting | undefined,
  value: string,
  dropInPath: string,
  managerBase: EngineScopeSetting | undefined,
): EngineScopeSetting | undefined {
  if (value === "") return managerBase;
  const assigned = parseEnvironmentAssignments(value)[ENGINE_SCOPE_KEY];
  if (assigned === undefined) return scope;
  return { value: assigned, source: { kind: "drop-in-environment", path: dropInPath } };
}

/** Environment= resolution: the --env flag or manager base, then each drop-in's Environment= in order. */
function resolveEnvironmentScope(
  parsed: InstallSystemdFlags,
  dropIns: ParsedKillModeDropIn[],
  managerBase: EngineScopeSetting | undefined,
): EngineScopeSetting | undefined {
  const flagScope = parsed.envOverrides[ENGINE_SCOPE_KEY];
  let scope: EngineScopeSetting | undefined =
    flagScope === undefined ? managerBase : { value: flagScope, source: { kind: "env-flag" } };
  for (const dropIn of dropIns) {
    for (const value of dropIn.settings.environmentValues) {
      scope = applyDropInEnvironmentValue(scope, value, dropIn.path, managerBase);
    }
  }
  return scope;
}

/** EnvironmentFile= list: --env-file entries, then drop-in entries (empty resets, '-' optional). */
function resolveEnvironmentFiles(
  parsed: InstallSystemdFlags,
  dropIns: ParsedKillModeDropIn[],
): KillModeEnvironmentFile[] {
  let files: KillModeEnvironmentFile[] = parsed.envFiles.map((path) => ({
    kind: "env-file",
    path,
  }));
  for (const dropIn of dropIns) {
    for (const value of dropIn.settings.environmentFileValues) {
      if (value === "") {
        files = [];
        continue;
      }
      files.push({
        kind: "drop-in",
        path: value.startsWith("-") ? value.slice(1) : value,
        dropInPath: dropIn.path,
      });
    }
  }
  return files;
}

function environmentFileScopeSource(entry: KillModeEnvironmentFile): EngineScopeSource {
  return entry.kind === "env-file"
    ? { kind: "env-file", path: entry.path }
    : { kind: "drop-in-environment-file", file: entry.path, dropInPath: entry.dropInPath };
}

/** EnvironmentFile= applies after Environment=; unreadable files are skipped. */
function applyEnvironmentFiles(
  deps: InstallLaunchdDeps,
  scope: EngineScopeSetting | undefined,
  files: KillModeEnvironmentFile[],
): EngineScopeSetting | undefined {
  let resolved = scope;
  for (const entry of files) {
    let text: string;
    try {
      text = deps.fs.readFileSync(entry.path, "utf8");
    } catch {
      continue;
    }
    const value = parseEnvFile(text)[ENGINE_SCOPE_KEY];
    if (value !== undefined) resolved = { value, source: environmentFileScopeSource(entry) };
  }
  return resolved;
}

// systemd applies EnvironmentFile= after Environment=, so either kind of
// setting can turn engine scopes off even when no --env flag does. The parser
// cannot read files; this runs before any install side effect.
function checkKillModeEnvFiles(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  dropIns: KillModeDropIn[],
  managerBase: EngineScopeSetting | undefined,
): { problem: string | null; scope: EngineScopeSetting | undefined } {
  if (parsed.killMode !== "mixed") return { problem: null, scope: undefined };
  const parsedDropIns: ParsedKillModeDropIn[] = dropIns.map((dropIn) => ({
    path: dropIn.path,
    settings: parseDropInServiceSettings(dropIn.text),
  }));
  const files = expandDropInEnvironmentFiles(
    resolveEnvironmentFiles(parsed, parsedDropIns),
    dropInSpecifiers(deps),
  );
  if (!files.ok) {
    return {
      problem: unresolvedEnvironmentFileRefusal(files.raw, files.dropInPath),
      scope: undefined,
    };
  }
  const scope = applyEnvironmentFiles(
    deps,
    resolveEnvironmentScope(parsed, parsedDropIns, managerBase),
    files.files,
  );
  if (scope?.value !== "off" || scope.source.kind === "env-flag") {
    return { problem: null, scope };
  }
  return { problem: engineScopeRefusal(scope.source), scope };
}

// #806: how the warning names where the resolved LLAMACTL_ENGINE_SCOPE came from.
function engineScopeSourceLabel(source: EngineScopeSource): string {
  switch (source.kind) {
    case "env-flag":
      return "--env";
    case "manager-environment":
      return "systemd user manager environment";
    case "env-file":
      return `--env-file ${source.path}`;
    case "drop-in-environment":
      return `drop-in ${source.path}`;
    case "drop-in-environment-file":
      return `EnvironmentFile ${source.file} from drop-in ${source.dropInPath}`;
  }
}

// #806: --kill-mode=mixed only protects engines when scopes are required; a
// value that is not exactly "require" (mirroring engineScopeOptIn in
// commands/agent.ts — no trim, no case folding) still lets a failed scope
// fall back to a direct spawn the unit's next stop, restart or crash kills.
function warnEngineScopeNotRequired(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  scope: EngineScopeSetting | undefined,
): void {
  if (parsed.killMode !== "mixed") return;
  if (scope?.value === "require") return;
  const state =
    scope === undefined
      ? "unset"
      : `set to ${JSON.stringify(scope.value)} (${engineScopeSourceLabel(scope.source)})`;
  deps.stderr(
    `agent install-systemd: warning: --kill-mode=mixed with LLAMACTL_ENGINE_SCOPE ${state} ` +
      "lets an engine whose systemd scope cannot be set up fall back to a direct spawn inside " +
      "the agent cgroup, where the unit's next stop, restart or crash kills it; pass " +
      "--env=LLAMACTL_ENGINE_SCOPE=require to refuse such a launch instead\n",
  );
}

interface InstallGuardResult {
  /** 1 when the guard refused, null when it passed. */
  exitCode: number | null;
  /** Whether the first check saw the unit loaded with a ControlGroup. */
  unitLoaded: boolean;
}

/** Pre-install guard for --kill-mode=mixed: env-file scope check, then the cgroup check. */
function checkInstallGuard(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  targets: InstallSystemdTargets,
): InstallGuardResult {
  const dropInsResult: KillModeDropInsResult =
    parsed.killMode === "mixed" && !parsed.dryRun
      ? readKillModeDropIns(deps, parsed, targets)
      : { ok: true, dropIns: [] };
  if (!dropInsResult.ok) {
    deps.stderr(`agent install-systemd: ${dropInsResult.problem}\n`);
    return { exitCode: 1, unitLoaded: false };
  }
  const managerEnvironmentResult: ManagerEngineScopeResult =
    parsed.killMode === "mixed" && !parsed.dryRun
      ? readManagerEngineScope(deps, parsed)
      : { ok: true, value: undefined };
  if (!managerEnvironmentResult.ok) {
    deps.stderr(`agent install-systemd: ${managerEnvironmentResult.problem}\n`);
    return { exitCode: 1, unitLoaded: false };
  }
  const managerBase: EngineScopeSetting | undefined =
    managerEnvironmentResult.value === undefined
      ? undefined
      : {
          value: managerEnvironmentResult.value,
          source: { kind: "manager-environment" },
        };
  const envResult = checkKillModeEnvFiles(deps, parsed, dropInsResult.dropIns, managerBase);
  if (envResult.problem !== null) {
    deps.stderr(`agent install-systemd: ${envResult.problem}\n`);
    return { exitCode: 1, unitLoaded: false };
  }
  if (parsed.dryRun) {
    warnEngineScopeNotRequired(deps, parsed, envResult.scope);
    return { exitCode: null, unitLoaded: false };
  }
  const guard = checkKillModeCgroup(deps, parsed, targets);
  if (guard.problem !== null) {
    deps.stderr(`agent install-systemd: ${guard.problem}\n`);
    return { exitCode: 1, unitLoaded: guard.loaded };
  }
  warnEngineScopeNotRequired(deps, parsed, envResult.scope);
  return { exitCode: null, unitLoaded: guard.loaded };
}

// -----------------------------------------------------------------------------
// Unit assembly + plan printing
// -----------------------------------------------------------------------------

function assembleSystemdUnit(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  targets: InstallSystemdTargets,
  installedPath: string,
): string {
  const args = ["agent", "serve", `--dir=${targets.dirArg}`];
  if (parsed.bind !== undefined) args.push(`--bind=${parsed.bind}`);
  if (parsed.port !== undefined) args.push(`--port=${String(parsed.port)}`);
  const options: BuildSystemdUnitOptions = {
    scope: parsed.scope,
    execPath: installedPath,
    args,
    env: buildPlistEnv(deps.env, parsed.envOverrides),
    envFiles: parsed.envFiles,
    killMode: parsed.killMode,
  };
  if (parsed.logDir !== undefined) options.logDir = parsed.logDir;
  if (parsed.scope === "system") options.workingDir = targets.dirArg;
  return buildSystemdUnit(options);
}

function printSystemdDryRunPlan(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  unit: string,
  targets: InstallSystemdTargets,
): void {
  const flag = systemdCtlFlag(parsed.scope);
  deps.stdout(unit);
  deps.stdout("\n");
  deps.stdout(`# unit path: ${targets.unitPath}\n`);
  deps.stdout(`# systemctl ${flag}daemon-reload\n`);
  deps.stdout(`# systemctl ${flag}enable ${targets.unitName}\n`);
  deps.stdout(`# systemctl ${flag}restart ${targets.unitName}\n`);
  if (parsed.scope === "user") {
    deps.stdout(`# loginctl enable-linger ${systemdUser(deps)}  (if Linger=no)\n`);
  }
}

function printSystemdSummary(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  targets: InstallSystemdTargets,
  installedPath: string,
  pid: number | undefined,
): void {
  const logs =
    parsed.logDir !== undefined
      ? `tail -f ${join(parsed.logDir, "stderr.log")}`
      : `journalctl ${systemdCtlFlag(parsed.scope)}-u ${targets.unitName} -f`;
  deps.stdout(
    `Installed:\n` +
      `  binary: ${installedPath}\n` +
      `  unit:   ${targets.unitPath}\n` +
      `  scope:  ${parsed.scope}\n` +
      `  pid:    ${String(pid)}\n` +
      `\n` +
      `Follow logs with:\n` +
      `  ${logs}\n`,
  );
}

// -----------------------------------------------------------------------------
// systemctl drive + polling
// -----------------------------------------------------------------------------

function systemdCtlArgs(scope: "user" | "system"): string[] {
  return scope === "system" ? [] : ["--user"];
}

function systemdCtlFlag(scope: "user" | "system"): string {
  return scope === "system" ? "" : "--user ";
}

interface SystemdPollResult {
  ok: boolean;
  pid?: number;
  reason?: string;
}

// A missing systemctl can leave stdout/stderr null at runtime even
// though SpawnSyncReturns<string> types them as strings; read through
// this shape so a stubbed/failed probe degrades instead of crashing.
interface SpawnProbeResult {
  status: number | null;
  stdout: string | null;
  stderr: string | null;
  error?: Error | null;
}

function firstPresent(...values: (string | null | undefined)[]): string {
  for (const value of values) {
    if (value !== null && value !== undefined && value !== "") return value;
  }
  return "";
}

/**
 * Poll `systemctl show` for up to `timeoutMs`, declaring healthy only
 * when the unit reports ActiveState=active with a positive MainPID.
 */
async function pollSystemdUnitActive(
  unitName: string,
  scope: "user" | "system",
  deps: InstallLaunchdDeps,
  timeoutMs = 15000,
  pollIntervalMs = 500,
): Promise<SystemdPollResult> {
  const deadline = deps.now() + timeoutMs;
  let lastState = "";
  while (deps.now() < deadline) {
    const res: SpawnProbeResult = deps.spawnSync(
      "systemctl",
      [...systemdCtlArgs(scope), "show", "-p", "ActiveState", "-p", "MainPID", unitName],
      { encoding: "utf8" },
    );
    const props = parseSystemctlShow(res.stdout ?? "");
    const pid = Number.parseInt(props["MainPID"] ?? "", 10);
    if (res.status === 0 && props["ActiveState"] === "active" && Number.isFinite(pid) && pid > 0) {
      return { ok: true, pid };
    }
    lastState = props["ActiveState"] ?? "";
    await deps.sleep(pollIntervalMs);
  }
  return {
    ok: false,
    reason:
      lastState === ""
        ? "timeout waiting for the unit to become active"
        : `timeout waiting for the unit to become active; last ActiveState=${lastState}`,
  };
}

/**
 * A user manager (and its units) stops at logout unless lingering is on.
 * Warn-only: the agent is running now, and auto-enabling lingering is
 * out of scope for an installer subcommand.
 */
function checkLinger(deps: InstallLaunchdDeps, scope: "user" | "system"): void {
  if (scope !== "user") return;
  const user = systemdUser(deps);
  const res: SpawnProbeResult = deps.spawnSync("loginctl", ["show-user", user, "-p", "Linger"], {
    encoding: "utf8",
  });
  const stdout = res.stdout ?? "";
  if (stdout.includes("Linger=yes")) return;
  const cause =
    res.error !== null && res.error !== undefined
      ? `could not check lingering for ${user} (${res.error.message})`
      : `lingering is off for ${user}`;
  deps.stderr(
    `agent install-systemd: warning: ${cause}; the unit stops at logout ` +
      `and takes the agent with it. Keep it up across logout with: loginctl enable-linger ${user}\n`,
  );
}

interface ExecuteSystemdInstallOpts {
  deps: InstallLaunchdDeps;
  parsed: InstallSystemdFlags;
  targets: InstallSystemdTargets;
  unit: string;
}

interface ExecuteSystemdInstallResult {
  code: number;
  pid?: number;
}

async function executeSystemdInstall(
  opts: ExecuteSystemdInstallOpts,
): Promise<ExecuteSystemdInstallResult> {
  const { deps, parsed, targets, unit } = opts;

  deps.fs.mkdirSync(dirname(targets.unitPath), { recursive: true });
  if (parsed.logDir !== undefined) deps.fs.mkdirSync(parsed.logDir, { recursive: true });
  deps.fs.writeFileSync(targets.unitPath, unit, { encoding: "utf8", mode: 0o644 });

  const steps: string[][] = [
    ["daemon-reload"],
    ["enable", targets.unitName],
    ["restart", targets.unitName],
  ];
  for (const step of steps) {
    const res: SpawnProbeResult = deps.spawnSync(
      "systemctl",
      [...systemdCtlArgs(parsed.scope), ...step],
      {
        encoding: "utf8",
      },
    );
    if (res.status !== 0) {
      const detail = firstPresent(res.stderr, res.stdout, res.error?.message);
      deps.stderr(`agent install-systemd: systemctl ${step.join(" ")} failed: ${detail}\n`);
      return { code: 1 };
    }
  }

  const poll = await pollSystemdUnitActive(targets.unitName, parsed.scope, deps);
  if (!poll.ok) {
    deps.stderr(
      `agent install-systemd: service did not become active — ${String(poll.reason)}\n` +
        `Inspect with: journalctl ${systemdCtlFlag(parsed.scope)}-u ${targets.unitName} -n 50\n`,
    );
    return { code: 1 };
  }

  checkLinger(deps, parsed.scope);
  return { code: 0, ...(poll.pid !== undefined ? { pid: poll.pid } : {}) };
}

// -----------------------------------------------------------------------------
// Top-level handler
// -----------------------------------------------------------------------------

async function resolveBinaryOrReport(
  deps: InstallLaunchdDeps,
  parsed: InstallSystemdFlags,
  installPath: string,
): Promise<string | null> {
  try {
    return await resolveBinary({
      source: parsed.source,
      installPath,
      scope: parsed.scope,
      repo: parsed.repo,
      dryRun: parsed.dryRun,
      deps,
    });
  } catch (err) {
    deps.stderr(`${(err as Error).message}\n`);
    return null;
  }
}

export async function runAgentInstallSystemd(
  argv: string[],
  depsOverride?: Partial<InstallLaunchdDeps>,
): Promise<number> {
  const deps: InstallLaunchdDeps = { ...defaultDeps(), ...(depsOverride ?? {}) };
  const parsed = parseInstallSystemdFlags(argv);
  if ("error" in parsed) {
    if (parsed.error === "__help") {
      deps.stdout(INSTALL_SYSTEMD_USAGE);
      return 0;
    }
    deps.stderr(`${parsed.error}\n\n${INSTALL_SYSTEMD_USAGE}`);
    return 1;
  }

  const preconditionExit = checkSystemdPreconditions(deps, parsed);
  if (preconditionExit !== null) return preconditionExit;

  const targets = resolveSystemdTargets(deps, parsed);

  // Guard before any binary copy or subprocess — same overwrite
  // protection install-launchd gives the plist.
  if (!parsed.dryRun && deps.fs.existsSync(targets.unitPath) && !parsed.force) {
    deps.stderr(`unit file already exists at ${targets.unitPath}; pass --force to overwrite.\n`);
    return 1;
  }

  const guard = checkInstallGuard(deps, parsed, targets);
  if (guard.exitCode !== null) return guard.exitCode;

  const installedPath = await resolveBinaryOrReport(deps, parsed, targets.installPath);
  if (installedPath === null) return 1;

  // The parser rejects newline-bearing flag values, so a throw here
  // means an unexpected template failure — report it instead of
  // crashing the CLI after the binary has already been copied.
  let unit: string;
  try {
    unit = assembleSystemdUnit(deps, parsed, targets, installedPath);
  } catch (err) {
    deps.stderr(`agent install-systemd: ${(err as Error).message}\n`);
    return 1;
  }
  warnIfLoopbackBind(deps, parsed.bind);

  if (parsed.dryRun) {
    printSystemdDryRunPlan(deps, parsed, unit, targets);
    return 0;
  }

  // Last point where a refusal is free: nothing has been written and no
  // daemon-reload, enable or restart has run yet.
  const recheckProblem = checkKillModeCgroupRecheck(deps, parsed, targets, guard.unitLoaded);
  if (recheckProblem !== null) {
    deps.stderr(`agent install-systemd: ${recheckProblem}\n`);
    return 1;
  }

  const result = await executeSystemdInstall({ deps, parsed, targets, unit });
  if (result.code !== 0) return result.code;

  printSystemdSummary(deps, parsed, targets, installedPath, result.pid);
  return 0;
}
