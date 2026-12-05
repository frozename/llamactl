// Service-manager abstraction for `llamactl update`: systemd --user units on
// Linux, launchd agents on macOS. The updater only ever stops, starts or
// restarts a unit it has positively matched to this checkout (or one the
// operator named explicitly); it never looks processes up by name.
import { basename, resolve } from "node:path";

import type { ExecFn, ExecResult } from "./deps.js";

export type ServiceRole = "agent" | "controller";
export type ServiceManagerKind = "launchd" | "systemd";
export type ServiceScope = "user" | "system";

export interface ServiceInfo {
  role: ServiceRole;
  /** systemd unit or launchd label. */
  name: string;
  /** The name came from a flag or env var rather than the default. */
  explicit: boolean;
  loaded: boolean;
  active: boolean;
  pid: number | null;
  argv: string[];
  /** systemd: the unit's control group path. */
  cgroup: string | null;
  /** systemd: KillMode (process keeps model hosts alive across a stop). */
  killMode: string | null;
  /** systemd: pids in the unit's cgroup, or null when unreadable. */
  cgroupProcs: number[] | null;
  /** Environment the service runs with (Environment= and EnvironmentFile=, or launchd's). */
  env: Record<string, string>;
  /** File the service writes stdout to, when it is a file. */
  stdoutPath: string | null;
  /** launchd: file the service writes stderr to, when it is a file of its own. */
  stderrPath?: string | null;
  /** systemd: stdout goes to the journal. */
  journal: boolean;
  /** launchd: the plist to bootstrap the job from again after a bootout. */
  plistPath: string | null;
}

export interface ServiceManager {
  kind: ServiceManagerKind;
  describe: (role: ServiceRole, name: string, explicit: boolean) => Promise<ServiceInfo>;
  stop: (info: ServiceInfo) => Promise<ExecResult>;
  start: (info: ServiceInfo) => Promise<ExecResult>;
  restart: (info: ServiceInfo) => Promise<ExecResult>;
  isActive: (info: ServiceInfo) => Promise<boolean>;
  /** Raw unit state for failure detail: launchd's `state`, null when not loaded. */
  state: (info: ServiceInfo) => Promise<string | null>;
  /** Service stdout written since `sinceMs`, for services logging to the journal. */
  journalSince: (info: ServiceInfo, sinceMs: number) => Promise<string | null>;
}

export const DEFAULT_UNITS: Record<ServiceManagerKind, Record<ServiceRole, string>> = {
  systemd: { controller: "llamactl-controller.service", agent: "llamactl-agent.service" },
  launchd: { controller: "com.llamactl.controller", agent: "com.llamactl.agent" },
};

/** launchd: hosts deployed by `llamactl infra` register the agent under this label. */
export const LAUNCHD_AGENT_FALLBACK = "com.llamactl.node-agent";

/** launchd: the label `install-launchd --scope=system` uses for the system-domain agent job. */
export const LAUNCHD_SYSTEM_AGENT_LABEL = "com.llamactl.agent.daemon";

export function pickServiceManagerKind(
  requested: string | null | undefined,
  platform: NodeJS.Platform,
): ServiceManagerKind | null {
  if (requested === "systemd" || requested === "launchd") return requested;
  if (platform === "linux") return "systemd";
  if (platform === "darwin") return "launchd";
  return null;
}

function emptyInfo(role: ServiceRole, name: string, explicit: boolean): ServiceInfo {
  return {
    role,
    name,
    explicit,
    loaded: false,
    active: false,
    pid: null,
    argv: [],
    cgroup: null,
    cgroupProcs: null,
    killMode: null,
    env: {},
    stdoutPath: null,
    stderrPath: null,
    journal: false,
    plistPath: null,
  };
}

// ---- systemd ---------------------------------------------------------------

/** `systemctl show` output as a key → value map (first `=` splits). */
export function parseSystemctlShow(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/** argv from a `systemctl show -p ExecStart` value: `{ path=… ; argv[]=a b c ; … }`. */
export function parseExecStartArgv(value: string): string[] {
  const start = value.indexOf("argv[]=");
  if (start < 0) return [];
  const rest = value.slice(start + "argv[]=".length);
  const end = rest.indexOf(" ; ");
  return (end < 0 ? rest : rest.slice(0, end)).split(/\s+/).filter((s) => s !== "");
}

enum EnvFileState {
  PreKey,
  Key,
  PreValue,
  Value,
  ValueEscape,
  SingleQuote,
  DoubleQuote,
  DoubleQuoteEscape,
  Comment,
}

interface EnvFileParser {
  state: EnvFileState;
  key: string;
  value: string;
  lastValueWhitespace: number | null;
  out: Record<string, string>;
}

const DOUBLE_QUOTE_ESCAPES = new Set(['"', "\\", "`", "$"]);
const VALUE_STATES = new Set<EnvFileState>([
  EnvFileState.PreValue,
  EnvFileState.Value,
  EnvFileState.ValueEscape,
  EnvFileState.SingleQuote,
  EnvFileState.DoubleQuote,
  EnvFileState.DoubleQuoteEscape,
]);

function isEnvNewline(c: string): boolean {
  return c === "\n" || c === "\r";
}

function isEnvWhitespace(c: string): boolean {
  return c === " " || c === "\t" || isEnvNewline(c);
}

function appendUnquotedValue(parser: EnvFileParser, c: string): void {
  if (!isEnvWhitespace(c)) {
    parser.lastValueWhitespace = null;
  } else {
    parser.lastValueWhitespace ??= parser.value.length;
  }
  parser.value += c;
}

function pushEnvAssignment(parser: EnvFileParser, stripTrailingWhitespace: boolean): void {
  const key = parser.key.trim().replace(/^export\s+/, "");
  const value =
    stripTrailingWhitespace && parser.lastValueWhitespace !== null
      ? parser.value.slice(0, parser.lastValueWhitespace)
      : parser.value;
  if (key !== "") parser.out[key] = value;
  parser.key = "";
  parser.value = "";
  parser.lastValueWhitespace = null;
}

function parseEnvPreKey(parser: EnvFileParser, c: string): void {
  if (c === "#" || c === ";") {
    parser.state = EnvFileState.Comment;
  } else if (!isEnvWhitespace(c)) {
    parser.state = EnvFileState.Key;
    parser.key = c;
  }
}

function parseEnvKey(parser: EnvFileParser, c: string): void {
  if (isEnvNewline(c)) {
    parser.state = EnvFileState.PreKey;
    parser.key = "";
  } else if (c === "=") {
    parser.state = EnvFileState.PreValue;
    parser.value = "";
    parser.lastValueWhitespace = null;
  } else {
    parser.key += c;
  }
}

function parseEnvPreValue(parser: EnvFileParser, c: string): void {
  if (isEnvNewline(c)) {
    parser.state = EnvFileState.PreKey;
    pushEnvAssignment(parser, false);
  } else if (c === "'") {
    parser.state = EnvFileState.SingleQuote;
  } else if (c === '"') {
    parser.state = EnvFileState.DoubleQuote;
  } else if (c === "\\") {
    parser.state = EnvFileState.ValueEscape;
  } else if (!isEnvWhitespace(c)) {
    parser.state = EnvFileState.Value;
    appendUnquotedValue(parser, c);
  }
}

function parseEnvValue(parser: EnvFileParser, c: string): void {
  if (isEnvNewline(c)) {
    parser.state = EnvFileState.PreKey;
    pushEnvAssignment(parser, true);
  } else if (c === "\\") {
    parser.state = EnvFileState.ValueEscape;
    parser.lastValueWhitespace = null;
  } else {
    appendUnquotedValue(parser, c);
  }
}

function parseEnvValueEscape(parser: EnvFileParser, c: string): void {
  parser.state = EnvFileState.Value;
  if (!isEnvNewline(c)) parser.value += c;
}

function parseEnvSingleQuote(parser: EnvFileParser, c: string): void {
  if (c === "'") {
    parser.state = EnvFileState.PreValue;
  } else {
    parser.value += c;
  }
}

function parseEnvDoubleQuote(parser: EnvFileParser, c: string): void {
  if (c === '"') {
    parser.state = EnvFileState.PreValue;
  } else if (c === "\\") {
    parser.state = EnvFileState.DoubleQuoteEscape;
  } else {
    parser.value += c;
  }
}

function parseEnvDoubleQuoteEscape(parser: EnvFileParser, c: string): void {
  parser.state = EnvFileState.DoubleQuote;
  if (DOUBLE_QUOTE_ESCAPES.has(c)) {
    parser.value += c;
  } else if (c !== "\n") {
    parser.value += `\\${c}`;
  }
}

function parseEnvComment(parser: EnvFileParser, c: string): void {
  if (isEnvNewline(c)) parser.state = EnvFileState.PreKey;
}

function consumeEnvFileChar(parser: EnvFileParser, c: string): void {
  switch (parser.state) {
    case EnvFileState.PreKey:
      parseEnvPreKey(parser, c);
      break;
    case EnvFileState.Key:
      parseEnvKey(parser, c);
      break;
    case EnvFileState.PreValue:
      parseEnvPreValue(parser, c);
      break;
    case EnvFileState.Value:
      parseEnvValue(parser, c);
      break;
    case EnvFileState.ValueEscape:
      parseEnvValueEscape(parser, c);
      break;
    case EnvFileState.SingleQuote:
      parseEnvSingleQuote(parser, c);
      break;
    case EnvFileState.DoubleQuote:
      parseEnvDoubleQuote(parser, c);
      break;
    case EnvFileState.DoubleQuoteEscape:
      parseEnvDoubleQuoteEscape(parser, c);
      break;
    case EnvFileState.Comment:
      parseEnvComment(parser, c);
      break;
  }
}

/**
 * Parses systemd EnvironmentFile syntax: continuations, quoting and escapes;
 * comments are recognized only at line start.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const parser: EnvFileParser = {
    state: EnvFileState.PreKey,
    key: "",
    value: "",
    lastValueWhitespace: null,
    out: {},
  };
  for (const c of text) consumeEnvFileChar(parser, c);
  if (VALUE_STATES.has(parser.state)) {
    pushEnvAssignment(parser, parser.state === EnvFileState.Value);
  }
  return parser.out;
}

/** One `Environment=` value: space-separated assignments, each optionally quoted. */
export function parseEnvironmentAssignments(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of value.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const token = match[1] ?? match[2] ?? match[3] ?? "";
    const eq = token.indexOf("=");
    if (eq > 0) out[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return out;
}

/** systemd.syntax(7): blank lines and `#`/`;` comments are ignored. */
export function isIgnoredUnitLine(line: string): boolean {
  return line === "" || line.startsWith("#") || line.startsWith(";");
}

function endsWithContinuation(line: string): boolean {
  let slashes = 0;
  while (line.charAt(line.length - 1 - slashes) === "\\") slashes += 1;
  return slashes % 2 === 1;
}

// systemd.syntax(7): a line ending in an odd number of backslashes continues on the next
// physical line, and comment lines drop out even mid-continuation (#806). CR is stripped
// per physical line; the trailing backslash becomes a space, an empty line ends a
// continuation, and a pending tail at EOF is emitted.
export function unitFileLogicalLines(text: string): string[] {
  const lines: string[] = [];
  let pending = "";
  for (const raw of text.split("\n")) {
    const physical = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const trimmed = physical.trim();
    if (trimmed !== "" && isIgnoredUnitLine(trimmed)) continue;
    if (endsWithContinuation(physical)) {
      pending += `${physical.slice(0, -1)} `;
      continue;
    }
    lines.push(pending + physical);
    pending = "";
  }
  if (pending !== "") lines.push(pending);
  return lines;
}

/**
 * The effective StandardOutput= in `systemctl cat` output (unit file plus
 * drop-ins in override order): the last assignment wins, an empty one resets.
 */
export function parseUnitStandardOutput(text: string): string | null {
  let value: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("StandardOutput=")) continue;
    const v = line.slice("StandardOutput=".length).trim();
    value = v === "" ? null : v;
  }
  return value;
}

/** Where a systemd StandardOutput= setting sends stdout. Unset means the journal. */
export function stdoutTarget(standardOutput: string | null): {
  path: string | null;
  journal: boolean;
} {
  if (
    standardOutput === null ||
    standardOutput === "inherit" ||
    standardOutput.startsWith("journal")
  ) {
    return { path: null, journal: true };
  }
  for (const prefix of ["append:", "file:", "truncate:"]) {
    if (standardOutput.startsWith(prefix)) {
      return { path: standardOutput.slice(prefix.length), journal: false };
    }
  }
  return { path: null, journal: false };
}

const SHOW_PROPS = [
  "Id",
  "LoadState",
  "ActiveState",
  "MainPID",
  "ExecStart",
  "ControlGroup",
  "KillMode",
  "Environment",
  "EnvironmentFiles",
];

function nonEmptyOrNull(value: string | undefined): string | null {
  return value === undefined || value === "" ? null : value;
}

/** Every value of a property `systemctl show` prints once per item (EnvironmentFiles). */
export function parseShowList(stdout: string, key: string): string[] {
  const prefix = `${key}=`;
  return stdout
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length))
    .filter((v) => v !== "");
}

/** `/path (ignore_errors=no)` → the path and whether a missing file is ignored. */
export function parseEnvironmentFileProp(value: string): { path: string; optional: boolean } {
  const match = /^(.*) \(ignore_errors=(yes|no)\)$/.exec(value);
  return match?.[1] === undefined
    ? { path: value, optional: false }
    : { path: match[1], optional: match[2] === "yes" };
}

/**
 * Expand the systemd specifiers a user unit's StandardOutput= path may use.
 * Null when one is left that this does not know (the path is then unusable).
 */
export function expandSpecifiers(value: string, spec: Record<string, string>): string | null {
  const missing: string[] = [];
  const out = value.replaceAll(/%(.)/g, (_m, c: string) => {
    if (c === "%") return "%";
    const v = spec[c];
    if (v === undefined) missing.push(c);
    return v ?? "";
  });
  return missing.length > 0 ? null : out;
}

/** Pids in a cgroup (v2 `cgroup.procs`), or null when it cannot be read. */
export function readCgroupProcs(
  cgroup: string | null,
  readFile: (path: string) => string | null,
): number[] | null {
  if (cgroup === null) return null;
  const text = readFile(`/sys/fs/cgroup${cgroup}/cgroup.procs`);
  if (text === null) return null;
  return text
    .split("\n")
    .map((l) => Number.parseInt(l, 10))
    .filter((n) => Number.isFinite(n) && n > 0);
}

/**
 * The environment a unit's processes get: Environment=, then EnvironmentFile=
 * in order (systemd lets the files override Environment=). Both come from
 * `systemctl show`, so unit specifiers are already expanded.
 */
function unitEnvironment(
  stdout: string,
  readFile: (path: string) => string | null,
): Record<string, string> {
  const env = parseEnvironmentAssignments(parseShowList(stdout, "Environment").join(" "));
  for (const raw of parseShowList(stdout, "EnvironmentFiles")) {
    Object.assign(env, parseEnvFile(readFile(parseEnvironmentFileProp(raw).path) ?? ""));
  }
  return env;
}

export function systemdManager(
  exec: ExecFn,
  readFile: (path: string) => string | null,
  specifiers: Record<string, string> = {},
  scope: ServiceScope = "user",
): ServiceManager {
  const ctl = async (...args: string[]): Promise<ExecResult> =>
    await exec(["systemctl", ...(scope === "user" ? ["--user"] : []), ...args]);
  return {
    kind: "systemd",
    describe: async (role, name, explicit): Promise<ServiceInfo> => {
      const info = emptyInfo(role, name, explicit);
      const show = await ctl("show", name, ...SHOW_PROPS.flatMap((p) => ["-p", p]));
      const props = parseSystemctlShow(show.stdout);
      if (show.code !== 0 || props["LoadState"] !== "loaded") return info;
      const pid = Number.parseInt(props["MainPID"] ?? "", 10);
      // `systemctl show` reports StandardOutput=append without the path.
      const out = stdoutTarget(parseUnitStandardOutput((await ctl("cat", name)).stdout));
      const cgroup = nonEmptyOrNull(props["ControlGroup"]);
      return {
        ...info,
        loaded: true,
        active: props["ActiveState"] === "active",
        pid: Number.isFinite(pid) && pid > 0 ? pid : null,
        argv: parseExecStartArgv(props["ExecStart"] ?? ""),
        cgroup,
        cgroupProcs: readCgroupProcs(cgroup, readFile),
        killMode: nonEmptyOrNull(props["KillMode"]),
        env: unitEnvironment(show.stdout, readFile),
        stdoutPath: out.path === null ? null : expandSpecifiers(out.path, specifiers),
        // StandardError=inherit: stderr follows the stdout target or the journal.
        stderrPath: null,
        journal: out.journal,
      };
    },
    stop: async (info) => await ctl("stop", info.name),
    start: async (info) => await ctl("start", info.name),
    restart: async (info) => await ctl("restart", info.name),
    isActive: async (info) => (await ctl("is-active", "--quiet", info.name)).code === 0,
    state: async (info): Promise<string | null> => {
      const stdout = (await ctl("is-active", info.name)).stdout.trim();
      return stdout === "" ? null : stdout;
    },
    journalSince: async (info, sinceMs): Promise<string | null> => {
      const r = await exec([
        "journalctl",
        ...(scope === "user" ? ["--user"] : []),
        "--unit",
        info.name,
        "--since",
        `@${String(Math.floor(sinceMs / 1000))}`,
        "--output",
        "cat",
        "--no-pager",
      ]);
      return r.code === 0 ? r.stdout : null;
    },
  };
}

// ---- launchd ---------------------------------------------------------------

export interface LaunchctlPrint {
  state: string | null;
  pid: number | null;
  argv: string[];
  stdoutPath: string | null;
  /** Present only when the job prints a separate `stderr path`. */
  stderrPath?: string | null;
  plistPath: string | null;
  env: Record<string, string>;
}

interface PrintCursor {
  depth: number;
  /** Name of the depth-2 block being read (`arguments`, `environment`, …). */
  block: string | null;
}

function advancePrintCursor(cursor: PrintCursor, line: string): boolean {
  if (line.endsWith("{")) {
    cursor.depth += 1;
    if (cursor.depth === 2) cursor.block = line.slice(0, -1).replace(/=\s*$/, "").trim();
    return true;
  }
  if (line === "}") {
    cursor.depth -= 1;
    if (cursor.depth < 2) cursor.block = null;
    return true;
  }
  return false;
}

/** The fields `llamactl update` needs from `launchctl print gui/<uid>/<label>`. */
export function parseLaunchctlPrint(stdout: string): LaunchctlPrint {
  const out: LaunchctlPrint = {
    state: null,
    pid: null,
    argv: [],
    stdoutPath: null,
    plistPath: null,
    env: {},
  };
  const cursor: PrintCursor = { depth: 0, block: null };
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (advancePrintCursor(cursor, line)) continue;
    if (cursor.depth === 1) applyPrintField(out, line);
    else if (cursor.depth === 2 && cursor.block !== null) {
      applyPrintBlockLine(out, cursor.block, line);
    }
  }
  return out;
}

function applyPrintField(out: LaunchctlPrint, line: string): void {
  const eq = line.indexOf(" = ");
  if (eq < 0) return;
  const key = line.slice(0, eq);
  const value = line.slice(eq + 3).trim();
  if (key === "state") out.state = value;
  else if (key === "pid") {
    const n = Number.parseInt(value, 10);
    out.pid = Number.isFinite(n) && n > 0 ? n : null;
  } else if (key === "stdout path") out.stdoutPath = value;
  else if (key === "stderr path") out.stderrPath = value;
  else if (key === "path") out.plistPath = value;
}

function applyPrintBlockLine(out: LaunchctlPrint, block: string, line: string): void {
  if (line === "") return;
  if (block === "arguments") out.argv.push(line);
  else if (block === "environment") {
    const arrow = line.indexOf(" => ");
    if (arrow > 0) out.env[line.slice(0, arrow)] = line.slice(arrow + 4);
  }
}

export function launchdManager(
  exec: ExecFn,
  uid: number,
  scope: ServiceScope = "user",
): ServiceManager {
  const domain = scope === "system" ? "system" : `gui/${String(uid)}`;
  const target = (info: ServiceInfo): string => `${domain}/${info.name}`;
  const print = async (name: string): Promise<LaunchctlPrint | null> => {
    const r = await exec(["launchctl", "print", `${domain}/${name}`]);
    return r.code === 0 ? parseLaunchctlPrint(r.stdout) : null;
  };
  return {
    kind: "launchd",
    describe: async (role, name, explicit): Promise<ServiceInfo> => {
      const info = emptyInfo(role, name, explicit);
      const p = await print(name);
      if (p === null) return info;
      return {
        ...info,
        loaded: true,
        active: p.state === "running",
        pid: p.pid,
        argv: p.argv,
        env: p.env,
        stdoutPath: p.stdoutPath,
        ...(p.stderrPath === undefined ? {} : { stderrPath: p.stderrPath }),
        plistPath: p.plistPath,
      };
    },
    stop: async (info) => await exec(["launchctl", "bootout", target(info)]),
    start: async (info): Promise<ExecResult> => {
      if (info.plistPath === null) {
        return {
          code: 1,
          stdout: "",
          stderr: `no plist recorded for ${info.name}; cannot bootstrap it`,
        };
      }
      return await exec(["launchctl", "bootstrap", domain, info.plistPath]);
    },
    restart: async (info) => await exec(["launchctl", "kickstart", "-k", target(info)]),
    isActive: async (info) => (await print(info.name))?.state === "running",
    state: async (info) => (await print(info.name))?.state ?? null,
    journalSince: () => Promise.resolve(null),
  };
}

export function makeServiceManager(
  kind: ServiceManagerKind,
  exec: ExecFn,
  readFile: (path: string) => string | null,
  uid: number,
  env: NodeJS.ProcessEnv,
): ServiceManager {
  if (kind === "launchd") return launchdManager(exec, uid);
  const specifiers: Record<string, string> = { U: String(uid), i: "", I: "" };
  if (env["HOME"] !== undefined) specifiers["h"] = env["HOME"];
  if (env["USER"] !== undefined) specifiers["u"] = env["USER"];
  if (env["XDG_RUNTIME_DIR"] !== undefined) specifiers["t"] = env["XDG_RUNTIME_DIR"];
  return systemdManager(exec, readFile, specifiers);
}

// ---- matching and safety ---------------------------------------------------

export function cliEntry(repo: string): string {
  return resolve(repo, "packages/cli/src/bin.ts");
}

function runsVerb(argv: readonly string[], role: ServiceRole): boolean {
  const i = argv.indexOf(role);
  return i >= 0 && argv[i + 1] === "serve";
}

/** Does this unit's command line run this checkout's bin.ts? */
export function runsCheckout(info: ServiceInfo, repo: string): boolean {
  const entry = cliEntry(repo);
  return info.argv.some((a) => a.startsWith("/") && resolve(a) === entry);
}

/**
 * Does this unit run `<role> serve` from this checkout? A default-named unit
 * must prove it; an explicitly named one is trusted with a warning when its
 * command line does not show the checkout (e.g. a wrapper script).
 */
export function checkServiceMatch(
  info: ServiceInfo,
  repo: string,
): { problems: string[]; warnings: string[] } {
  if (!info.loaded) return { problems: [`${info.name} is not loaded`], warnings: [] };
  const entry = cliEntry(repo);
  const fromCheckout = runsCheckout(info, repo);
  const verb = runsVerb(info.argv, info.role);
  if (fromCheckout && verb) return { problems: [], warnings: [] };
  const what = `${info.name} does not run '${info.role} serve' from ${entry} (command: ${info.argv.join(" ") || "unknown"})`;
  return info.explicit
    ? { problems: [], warnings: [`${what}; trusting it because it was named explicitly`] }
    : { problems: [what], warnings: [] };
}

/** The bun binary a unit runs bin.ts with, or null (wrapper script, compiled binary). */
export function serviceBun(info: ServiceInfo, repo: string): string | null {
  const [exe, script] = info.argv;
  if (exe === undefined || script === undefined) return null;
  if (!basename(exe).startsWith("bun") || resolve(script) !== cliEntry(repo)) return null;
  return exe;
}

/** The cgroup v2 path in a /proc/<pid>/cgroup file (systemd's v1 hierarchy as a fallback). */
export function parseCgroupPath(text: string): string | null {
  let v1: string | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("0::")) return line.slice(3).trim();
    if (line.includes(":name=systemd:")) {
      v1 = line.slice(line.indexOf(":name=systemd:") + 14).trim();
    }
  }
  return v1;
}

export function cgroupWithin(path: string, unitCgroup: string): boolean {
  return path === unitCgroup || path.startsWith(`${unitCgroup}/`);
}

/** The service whose cgroup contains `selfCgroup`, if any. */
export function enclosingService(
  selfCgroup: string | null,
  services: readonly ServiceInfo[],
): ServiceInfo | null {
  if (selfCgroup === null) return null;
  return services.find((s) => s.cgroup !== null && cgroupWithin(selfCgroup, s.cgroup)) ?? null;
}

/** Parent pids of `pid`, nearest first, via `ps` (macOS has no cgroups). */
export async function ancestorPids(exec: ExecFn, pid: number, max = 64): Promise<number[]> {
  const out: number[] = [];
  let current = pid;
  for (let i = 0; i < max; i += 1) {
    const r = await exec(["ps", "-o", "ppid=", "-p", String(current)]);
    const ppid = Number.parseInt(r.stdout.trim(), 10);
    if (r.code !== 0 || !Number.isFinite(ppid) || ppid <= 1) break;
    out.push(ppid);
    current = ppid;
  }
  return out;
}

/** A systemd KillMode under which stopping the unit also kills processes it spawned. */
export function killsChildren(info: ServiceInfo): boolean {
  return info.killMode !== null && info.killMode !== "process" && info.killMode !== "none";
}

/**
 * Stopping a unit whose KillMode kills its whole cgroup (control-group, mixed)
 * while that cgroup holds anything besides the main process would take those
 * processes down: refuse. Null when it is safe or the cgroup is unreadable.
 */
export function killModeProblem(info: ServiceInfo): string | null {
  if (!killsChildren(info) || info.cgroupProcs === null) return null;
  const others = info.cgroupProcs.filter((p) => p !== info.pid);
  if (others.length === 0) return null;
  return `${info.name} has KillMode=${String(info.killMode)} and ${String(others.length)} other process(es) in its cgroup (pid ${others.join(", ")}): stopping it would kill them; set KillMode=process on the unit first`;
}

/** Fallback when the unit's cgroup.procs is unreadable: the hosts found through pid files. */
function hostsInUnitCgroup(
  unit: ServiceInfo,
  cgroup: string,
  hosts: readonly { name: string; pid: number }[],
  readFile: (path: string) => string | null,
): string[] {
  return hosts.flatMap((h) => {
    const hostCgroup = parseCgroupPath(readFile(`/proc/${String(h.pid)}/cgroup`) ?? "");
    if (hostCgroup === null || !cgroupWithin(hostCgroup, cgroup)) return [];
    return [
      `${unit.name} has KillMode=${String(unit.killMode)}: stopping it would kill ${h.name} (pid ${String(h.pid)}); set KillMode=process on the unit first`,
    ];
  });
}

/**
 * Why stopping `unit` would take a model host down: with a readable cgroup any
 * process besides the main one blocks a KillMode that kills the cgroup; with an
 * unreadable one, the hosts found through their pid files stand in. The update
 * asks twice, in the preflight and again right before each stop or restart.
 */
export function unitKillModeProblems(
  unit: ServiceInfo,
  hosts: readonly { name: string; pid: number }[],
  readFile: (path: string) => string | null,
): string[] {
  if (unit.cgroup === null || !killsChildren(unit)) return [];
  if (unit.cgroupProcs === null) return hostsInUnitCgroup(unit, unit.cgroup, hosts, readFile);
  const problem = killModeProblem(unit);
  return problem === null ? [] : [problem];
}
