/**
 * `llamactl doctor [units]` — read-only probe for Linux systemd user
 * unit OOMScoreAdjust, controller KillMode, and the agent
 * KillMode/LLAMACTL_ENGINE_SCOPE pair. It inspects
 * `<unitDir>/<unit>` and `<unitDir>/<unit>.d/*.conf` (where
 * `<unitDir>` comes from XDG_CONFIG_HOME or ~/.config/systemd/user)
 * and merges assignments the way systemd does (last wins, empty
 * resets, the key must match exactly, and invalid values are ignored
 * so the previous value stays). It does NOT read /etc/systemd/user,
 * ~/.config/systemd/user.control or /run drop-ins. EnvironmentFile=
 * paths in the agent check have %h, %u, %U, %t, %i/%I and %% expanded,
 * and a path with any other specifier is skipped. It joins backslash
 * line continuations the way systemd does before parsing keys.
 * The agent check also reads `systemctl --user show-environment` when
 * the unit itself leaves LLAMACTL_ENGINE_SCOPE unset. The live agent
 * cgroup check additionally reads `systemctl --user show` and
 * cgroup.procs, whose process list is a point-in-time snapshot.
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

import type { CheckResult } from "./doctor.js";

import { existsSync, readdirSync, readFileSync } from "../safe-fs.js";
import {
  DEFAULT_UNITS,
  expandSpecifiers,
  parseEnvFile,
  parseEnvironmentAssignments,
  parseSystemctlShow,
  readCgroupProcs,
  unitFileLogicalLines,
} from "./update/services.js";

export interface AgentUnitCgroup {
  killMode: string | null;
  mainPid: number | null;
  cgroup: string;
  procs: number[];
}

export interface UnitOomProbeOptions {
  platform: NodeJS.Platform;
  unitDir: string;
  /** Env used to expand specifiers in agent EnvironmentFile= paths; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** uid behind the %U specifier; defaults to process.getuid?.(). */
  uid?: number;
  /**
   * systemd user manager environment, i.e. the stdout of
   * `systemctl --user show-environment`. It is consulted only when the
   * unit leaves LLAMACTL_ENGINE_SCOPE unset, so leaving it unset keeps
   * the probe reading nothing but the unit files.
   */
  managerEnvironment?: () => string | null;
  /**
   * Live agent unit state from `systemctl --user show` plus its
   * cgroup.procs. When it is left unset, the probe reads only the unit
   * files. The process list is a point-in-time snapshot of cgroup.procs.
   */
  agentUnitCgroup?: () => AgentUnitCgroup | null;
}

export function defaultUnitDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "systemd", "user");
}

/** Production probe options: the real unit dir plus the live systemd user manager environment. */
export function defaultUnitProbeOptions(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): UnitOomProbeOptions {
  return {
    platform,
    unitDir: defaultUnitDir(env),
    managerEnvironment: readManagerEnvironment,
    agentUnitCgroup: () => readAgentUnitCgroup(DEFAULT_UNITS.systemd.agent),
  };
}

function listUnitSources(unitDir: string, unit: string): string[] {
  const sources: string[] = [];
  const unitPath = join(unitDir, unit);
  if (existsSync(unitPath)) {
    sources.push(unit);
  }
  const dropInDir = join(unitDir, `${unit}.d`);
  if (!existsSync(dropInDir)) return sources;
  for (const f of readdirSync(dropInDir).sort()) {
    if (f.endsWith(".conf")) {
      sources.push(`${unit}.d/${f}`);
    }
  }
  return sources;
}

function parseServiceAssignments(text: string, key: string): (string | null)[] {
  const assignments: (string | null)[] = [];
  let section = "";
  for (const raw of unitFileLogicalLines(text)) {
    const line = raw.trim();
    if (line === "") continue;
    if (line.startsWith("#") || line.startsWith(";")) continue;
    const headerMatch = /^\[(.+)\]$/.exec(line);
    if (headerMatch) {
      section = headerMatch[1] ?? "";
      continue;
    }
    if (section !== "Service") continue;
    extractServiceValue(line, key, assignments);
  }
  return assignments;
}

function extractServiceValue(line: string, key: string, out: (string | null)[]): void {
  // systemd splits at the first '=' and matches the trimmed key exactly;
  // an unknown key such as OOMScoreAdjustX= is ignored.
  const eqPos = line.indexOf("=");
  if (eqPos < 0) return;
  if (line.slice(0, eqPos).trim() !== key) return;
  const value = line.slice(eqPos + 1).trim();
  out.push(value === "" ? null : value);
}

/** Parses the way systemd's safe_atoi does (a leading '+' is accepted). */
function parseOomInteger(raw: string): number | undefined {
  const digits = raw.startsWith("+") ? raw.slice(1) : raw;
  const n = Number.parseInt(digits, 10);
  if (!Number.isFinite(n) || digits !== String(n)) return undefined;
  return n;
}

interface FileAssignment {
  raw: string;
  source: string;
}

interface EffectiveOom {
  eff: FileAssignment | undefined;
  ignored: FileAssignment[];
}

function effectiveOom(unitDir: string, sources: string[]): EffectiveOom {
  // Track the file that made each assignment: the effective value's
  // source is the file that last set it, not the last file read (a later
  // drop-in may set only Environment= and leave OOMScoreAdjust alone).
  let eff: FileAssignment | undefined;
  const ignored: FileAssignment[] = [];
  for (const source of sources) {
    const text = readFileSync(join(unitDir, source), "utf8");
    for (const a of parseServiceAssignments(text, "OOMScoreAdjust")) {
      if (a === null) {
        eff = undefined;
        continue;
      }
      // systemd rejects an integer outside -1000..1000 with "ignoring"
      // and keeps the previous value (and its source).
      const n = parseOomInteger(a);
      if (n !== undefined && (n < -1000 || n > 1000)) {
        ignored.push({ raw: a, source });
        continue;
      }
      eff = { raw: a, source };
    }
  }
  return { eff, ignored };
}

function withIgnored(result: CheckResult, ignored: FileAssignment[], fix: string): CheckResult {
  if (ignored.length === 0) return result;
  const notes = ignored
    .map((i) => `OOMScoreAdjust=${i.raw} (${i.source}) is outside -1000..1000 and ignored`)
    .join("; ");
  return { ...result, status: "warn", message: `${result.message}; ${notes}`, fix };
}

function toCheckResult(unit: string, { eff, ignored }: EffectiveOom, unitDir: string): CheckResult {
  const fix = `add ${join(unitDir, unit + ".d", "oom.conf")} with [Service] OOMScoreAdjust=100, then systemctl --user daemon-reload and restart ${unit} (units installed before #330 are not rewritten; only ${unitDir} is inspected — drop-ins under /etc/systemd/user and user.control are not read)`;
  return withIgnored(baseCheckResult(unit, eff, fix), ignored, fix);
}

function baseCheckResult(unit: string, eff: FileAssignment | undefined, fix: string): CheckResult {
  if (eff === undefined) {
    return {
      system: "units",
      status: "warn",
      message: `${unit} sets no OOMScoreAdjust: it inherits the user manager default (200), so the kernel OOM killer picks it before dev jobs (#196)`,
      fix,
    };
  }
  const n = parseOomInteger(eff.raw);
  if (n === undefined) {
    return {
      system: "units",
      status: "warn",
      message: `${unit} OOMScoreAdjust=${eff.raw} (${eff.source}) is not an integer`,
      fix,
    };
  }
  if (n > 100) {
    return {
      system: "units",
      status: "warn",
      message: `${unit} OOMScoreAdjust=${String(n)} (${eff.source}) is above 100: the kernel OOM killer picks it before dev jobs (#196)`,
      fix,
    };
  }
  if (n === 100) {
    return {
      system: "units",
      status: "ok",
      message: `${unit} OOMScoreAdjust=${String(n)} (${eff.source})`,
    };
  }
  return {
    system: "units",
    status: "ok",
    message: `${unit} OOMScoreAdjust=${String(n)} (${eff.source}): values below 100 apply only under a root-run manager; an unprivileged user manager keeps its own floor (normally 100)`,
  };
}

function isKillModeValue(raw: string): boolean {
  return raw === "control-group" || raw === "mixed" || raw === "process" || raw === "none";
}

function effectiveKillMode(unitDir: string, sources: string[]): FileAssignment | undefined {
  let eff: FileAssignment | undefined;
  for (const source of sources) {
    const text = readFileSync(join(unitDir, source), "utf8");
    for (const a of parseServiceAssignments(text, "KillMode")) {
      if (a === null) {
        eff = undefined;
      } else if (isKillModeValue(a)) {
        eff = { raw: a, source };
      }
    }
  }
  return eff;
}

const ENGINE_SCOPE_KEY = "LLAMACTL_ENGINE_SCOPE";

const MANAGER_SCOPE_SOURCE = "systemd user manager environment";

/** stdout of `systemctl --user show-environment`, or null when it cannot be read. */
export function readManagerEnvironment(): string | null {
  try {
    const probe = spawnSync("systemctl", ["--user", "show-environment"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    // A zero exit means the process ran, so the utf8 stdout is a string.
    return probe.status === 0 ? probe.stdout : null;
  } catch {
    return null;
  }
}

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function showAgentUnit(unit: string): Record<string, string> | null {
  try {
    const probe = spawnSync(
      "systemctl",
      [
        "--user",
        "show",
        "-p",
        "LoadState",
        "-p",
        "KillMode",
        "-p",
        "MainPID",
        "-p",
        "ControlGroup",
        unit,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    return probe.status === 0 ? parseSystemctlShow(probe.stdout) : null;
  } catch {
    return null;
  }
}

export function readAgentUnitCgroup(
  unit: string,
  readFile: (path: string) => string | null = readFileOrNull,
): AgentUnitCgroup | null {
  const shown = showAgentUnit(unit);
  if (shown === null) return null;
  if (shown["LoadState"] !== "loaded") return null;
  const cgroup = shown["ControlGroup"] ?? "";
  if (cgroup === "") return null;
  const procs = readCgroupProcs(cgroup, readFile);
  if (procs === null) return null;
  const pid = Number.parseInt(shown["MainPID"] ?? "", 10);
  const killMode = shown["KillMode"] ?? "";
  return {
    killMode: killMode === "" ? null : killMode,
    mainPid: Number.isFinite(pid) && pid > 0 ? pid : null,
    cgroup,
    procs,
  };
}

/** show-environment prints KEY=value lines; a later line replaces an earlier one. */
function managerEngineScope(text: string): string | undefined {
  let value: string | undefined;
  for (const line of text.split("\n")) {
    const entry = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (entry.startsWith(`${ENGINE_SCOPE_KEY}=`)) {
      value = entry.slice(ENGINE_SCOPE_KEY.length + 1);
    }
  }
  return value;
}

function inlineEnvironmentScope(
  text: string,
  initial: FileAssignment | undefined,
  source: string,
): FileAssignment | undefined {
  let scope = initial;
  for (const assignment of parseServiceAssignments(text, "Environment")) {
    if (assignment === null) {
      scope = undefined;
      continue;
    }
    const value = parseEnvironmentAssignments(assignment)[ENGINE_SCOPE_KEY];
    if (value !== undefined) scope = { raw: value, source };
  }
  return scope;
}

function environmentFileList(text: string, initial: string[]): string[] {
  let files = initial;
  for (const assignment of parseServiceAssignments(text, "EnvironmentFile")) {
    if (assignment === null) {
      files = [];
      continue;
    }
    files.push(assignment.startsWith("-") ? assignment.slice(1) : assignment);
  }
  return files;
}

/** Specifiers for the agent unit (never a template); `%%` is handled by expandSpecifiers. */
function unitSpecifiers(opts: UnitOomProbeOptions): Record<string, string> {
  const env = opts.env ?? process.env;
  const uid = opts.uid ?? process.getuid?.();
  const spec: Record<string, string> = { i: "", I: "" };
  if (env["HOME"] !== undefined) spec["h"] = env["HOME"];
  if (env["USER"] !== undefined) spec["u"] = env["USER"];
  if (env["XDG_RUNTIME_DIR"] !== undefined) spec["t"] = env["XDG_RUNTIME_DIR"];
  if (uid !== undefined) spec["U"] = String(uid);
  return spec;
}

function environmentFileScope(
  file: string,
  specifiers: Record<string, string>,
): FileAssignment | undefined {
  // An unresolvable specifier is the same quiet skip as a missing file:
  // doctor is advisory, and the install guards are the fail-closed ones.
  const path = expandSpecifiers(file, specifiers);
  if (path === null) return undefined;
  try {
    const value = parseEnvFile(readFileSync(path, "utf8"))[ENGINE_SCOPE_KEY];
    return value === undefined ? undefined : { raw: value, source: path };
  } catch {
    return undefined;
  }
}

function applyEnvironmentFiles(
  initial: FileAssignment | undefined,
  files: string[],
  specifiers: Record<string, string>,
): FileAssignment | undefined {
  let scope = initial;
  for (const file of files) {
    const fileScope = environmentFileScope(file, specifiers);
    if (fileScope !== undefined) scope = fileScope;
  }
  return scope;
}

function effectiveEngineScope(
  unitDir: string,
  sources: string[],
  specifiers: Record<string, string>,
): FileAssignment | undefined {
  let scope: FileAssignment | undefined;
  let environmentFiles: string[] = [];
  for (const source of sources) {
    const text = readFileSync(join(unitDir, source), "utf8");
    scope = inlineEnvironmentScope(text, scope, source);
    environmentFiles = environmentFileList(text, environmentFiles);
  }
  return applyEnvironmentFiles(scope, environmentFiles, specifiers);
}

/**
 * Unit-level sources win over the user manager environment, which is a
 * login-time global: read it only when nothing in the unit set chose a
 * value, so an explicit on stays quiet without spawning systemctl.
 */
function effectiveAgentEngineScope(
  unitDir: string,
  sources: string[],
  opts: UnitOomProbeOptions,
): FileAssignment | undefined {
  const unitScope = effectiveEngineScope(unitDir, sources, unitSpecifiers(opts));
  if (unitScope !== undefined) return unitScope;
  const managerText = opts.managerEnvironment?.();
  if (managerText === null || managerText === undefined) return undefined;
  const raw = managerEngineScope(managerText);
  return raw === undefined ? undefined : { raw, source: MANAGER_SCOPE_SOURCE };
}

function scopeFix(scope: FileAssignment, unit: string, unitDir: string): string {
  const killModeFix = `add ${join(unitDir, unit + ".d", "killmode.conf")} with [Service] KillMode=process, then systemctl --user daemon-reload before the next stop or restart`;
  if (scope.source === MANAGER_SCOPE_SOURCE) {
    return `run systemctl --user unset-environment ${ENGINE_SCOPE_KEY} (or set ${ENGINE_SCOPE_KEY} in the unit), or add ${killModeFix}`;
  }
  return `remove ${ENGINE_SCOPE_KEY}=off (unit, drop-in or EnvironmentFile), or add ${killModeFix} (only ${unitDir} is inspected — drop-ins under /etc/systemd/user and user.control are not read)`;
}

function agentKillModeEngineScopeCheckResult(
  unit: string,
  killMode: FileAssignment | undefined,
  scope: FileAssignment,
  unitDir: string,
): CheckResult {
  const scopeClause = `but LLAMACTL_ENGINE_SCOPE=off (${scope.source}): engines the agent launches are direct spawns inside its cgroup, so stopping or restarting it kills them (#806)`;
  const fix = scopeFix(scope, unit, unitDir);
  if (killMode === undefined) {
    return {
      system: "units",
      status: "warn",
      message: `${unit} sets no KillMode: systemd's default control-group ${scopeClause}`,
      fix,
    };
  }
  return {
    system: "units",
    status: "warn",
    message: `${unit} KillMode=${killMode.raw} (${killMode.source}) ${scopeClause}`,
    fix,
  };
}

function killModeCheckResult(
  unit: string,
  eff: FileAssignment | undefined,
  unitDir: string,
): CheckResult {
  const fix = `add ${join(unitDir, unit + ".d", "killmode.conf")} with [Service] KillMode=process, then systemctl --user daemon-reload before the next stop or restart (restarting first would kill the hosts; only ${unitDir} is inspected — drop-ins under /etc/systemd/user and user.control are not read)`;
  if (eff === undefined) {
    return {
      system: "units",
      status: "warn",
      message: `${unit} sets no KillMode: systemd's default control-group kills every model host the controller started when the unit stops or restarts (#806)`,
      fix,
    };
  }
  if (eff.raw === "process" || eff.raw === "none") {
    return {
      system: "units",
      status: "ok",
      message: `${unit} KillMode=${eff.raw} (${eff.source})`,
    };
  }
  return {
    system: "units",
    status: "warn",
    message: `${unit} KillMode=${eff.raw} (${eff.source}): the controller never launches model hosts in their own systemd scopes, so stopping or restarting it kills every host it started (#806)`,
    fix,
  };
}

// Must match killsChildren in update/services.ts exactly; the K1 parity
// test pins this: an unknown mode counts as killing.
function killsAgentCgroup(killMode: string | null): boolean {
  return killMode !== null && killMode !== "process" && killMode !== "none";
}

function agentCgroupStrays(probe: AgentUnitCgroup): number[] {
  if (!killsAgentCgroup(probe.killMode)) return [];
  return probe.procs.filter((pid) => probe.mainPid === null || pid !== probe.mainPid);
}

function agentCgroupCheckResult(
  unit: string,
  probe: AgentUnitCgroup,
  strays: number[],
  unitDir: string,
): CheckResult {
  return {
    system: "units",
    status: "warn",
    message: `${unit} KillMode=${String(probe.killMode)} (systemctl --user show) and its cgroup ${probe.cgroup} holds ${String(strays.length)} process(es) besides its main process (pid ${strays.join(", ")}): stopping or restarting the agent kills them, and 'llamactl update' refuses until they are gone (#806)`,
    fix: `stop those workloads and start them again so each engine relaunches in its own systemd scope (an unchanged re-apply adopts the running engine and does not move it; check LLAMACTL_ENGINE_SCOPE and the user bus first), or add ${join(unitDir, unit + ".d", "killmode.conf")} with [Service] KillMode=process, then systemctl --user daemon-reload before the next stop or restart; this is a point-in-time read of cgroup.procs, so re-run llamactl doctor to confirm before acting`,
  };
}

export function checkAgentUnitCgroup(opts: UnitOomProbeOptions): CheckResult[] {
  if (opts.platform !== "linux") return [];
  const unitDir = opts.unitDir;
  const unit = DEFAULT_UNITS.systemd.agent;
  if (listUnitSources(unitDir, unit).length === 0) return [];
  const probe = opts.agentUnitCgroup?.();
  if (probe === null || probe === undefined) return [];
  const strays = agentCgroupStrays(probe);
  if (strays.length === 0) return [];
  return [agentCgroupCheckResult(unit, probe, strays, unitDir)];
}

export function checkUnitOomScores(opts: UnitOomProbeOptions): CheckResult[] {
  if (opts.platform !== "linux") return [];
  const results: CheckResult[] = [];
  const unitDir = opts.unitDir;
  for (const unit of [DEFAULT_UNITS.systemd.controller, DEFAULT_UNITS.systemd.agent]) {
    const sources = listUnitSources(unitDir, unit);
    if (sources.length === 0) continue;
    const eff = effectiveOom(unitDir, sources);
    results.push(toCheckResult(unit, eff, unitDir));
  }
  return results;
}

export function checkControllerKillMode(opts: UnitOomProbeOptions): CheckResult[] {
  if (opts.platform !== "linux") return [];
  const unitDir = opts.unitDir;
  const unit = DEFAULT_UNITS.systemd.controller;
  const sources = listUnitSources(unitDir, unit);
  if (sources.length === 0) return [];
  return [killModeCheckResult(unit, effectiveKillMode(unitDir, sources), unitDir)];
}

export function checkAgentKillModeEngineScope(opts: UnitOomProbeOptions): CheckResult[] {
  if (opts.platform !== "linux") return [];
  const unitDir = opts.unitDir;
  const unit = DEFAULT_UNITS.systemd.agent;
  const sources = listUnitSources(unitDir, unit);
  if (sources.length === 0) return [];
  const killMode = effectiveKillMode(unitDir, sources);
  if (killMode !== undefined && (killMode.raw === "process" || killMode.raw === "none")) return [];
  const scope = effectiveAgentEngineScope(unitDir, sources, opts);
  if (scope?.raw !== "off") return [];
  return [agentKillModeEngineScopeCheckResult(unit, killMode, scope, unitDir)];
}
