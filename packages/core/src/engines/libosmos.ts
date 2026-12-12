// libosmos engine adapter for osmos-api (mrsirg97-rgb/libosmos v0.5.5
// @934b51b9). osmos-api decodes greedily only and returns a 400 for
// temperature != 0 or top_p != 1 (tools/api/request.c); stop and n are
// constrained too. The llamactl proxy rewrites libosmos requests to
// greedy before forwarding — temperature 0, top_p 1, n 1, and stop is
// DROPPED, so generation runs past client stop strings (a semantic
// change acceptable for a benchmark arm); every rewrite is logged as
// libosmos_greedy_rewrite. The endpoint host must be exactly 127.0.0.1:
// osmos-api binds IPv4 via inet_pton, and llamactl's state validator and
// bind gate accept no other IPv4 loopback. Asset flags (--picks, --dspark)
// must name existing paths inside the models dir (or absolute paths), and a
// flag token is never taken as a flag value. --picks must be a regular file
// and --dspark a directory, both checked before a prior host is reaped and
// again at launch, with symlinks followed. A --dspark directory must hold
// regular dspark.json and dspark.bin files, checked at the same two points.
// --budget takes a plain positive decimal GiB value or "auto", with no hex,
// exponent, sign, leading zero or surrounding whitespace, the same
// strictness as the integer flags. A declared
// readiness may only add conditions to the built-in GET /health 200
// {"status":"ok"} gate, never replace it with an earlier or weaker signal.
// A split model's rel must name its -00001-of-N first shard. The hosted
// model rel must stay lexically inside the models dir and is refused at
// validateSpec, so apply and start refuse an escaping rel before the
// manifest is saved or a prior host is reaped; existence is still checked
// at launch. osmos.json is replaced atomically through a same-dir 0600 temp
// file and a rename, so it is never written through a symlink or hard link
// and a concurrent capacity reader never sees a torn config. A `.osmos` that
// is already a symlink or non-directory at launch is refused before anything
// is chmodded or written, and this check also runs read-only in the launch
// preflight, before the manifest is saved or a prior host is reaped.
// A concurrent swap after that check is out of scope.
// osmos-api serves the model through an `osmos-serve` it execs from the
// directory of its own resolved binary, so that sibling must be an executable
// regular file beside the real `osmos-api` before a host is accepted. osmos-api
// itself must be an executable regular file too, with symlinks followed, and it
// is checked before its osmos-serve sibling so that a start is refused before
// the prior host is reaped.

import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";

import type {
  EngineAdapter,
  EngineBootEnv,
  ModelHostReadiness,
  ModelHostSpecForEngine,
} from "./types.js";

import { resolveEnv } from "../env.js";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "../safe-fs.js";
import { ensureWorkloadRuntimeDir, workloadRuntimeDir } from "../workloadRuntime.js";
import { readGgufArchitecture } from "./gguf-architecture.js";
import { gracefulShutdownGroup, pollUntilModelIds } from "./lifecycle.js";

const OWNED_FLAGS = new Set(["--config", "--host", "--port", "--engine"]);
const OS_FLAGS = new Set([
  "--picks",
  "--dspark",
  "--budget",
  "--max-context",
  "--parallel",
  "--max-tokens",
  "--no-guess",
]);
const OS_FLAG_PREFIX = "--";
const OS_ID_PREFIX = "osmos-";
const INT_FLAG_RE = /^[1-9]\d*$/;
const BUDGET_GIB_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const INT_MAX = 10_000_000;
// #557: osmos-api 934b51b9 include/osmos/run/drafter.h drafter_create reads
// the drafter from dir (dspark.json, dspark.bin), and include/osmos/model/
// dspark.h dspark_index reads dir/dspark.json and the tensors in dir/dspark.bin.
// A drafter dir missing either file makes osmos-serve fail at startup, after
// the prior host was reaped.
const DSPARK_FILES = ["dspark.json", "dspark.bin"] as const;
const PACK_MAX_BYTES = 63;
const SPLIT_SHARD_RE = /-(\d{5})-of-(\d{5})\.gguf$/;
const OSMOS_DIALECT_ARCHITECTURES: readonly string[] = ["deepseek41", "qwen4exp"];
const OS_READINESS: ModelHostReadiness = {
  path: "/health",
  expectStatus: 200,
  expectJson: { status: "ok" },
};

interface ParsedOsArgs {
  picks?: string;
  dspark?: string;
  budget?: string;
  maxContext?: string;
  parallel?: string;
  maxTokens?: string;
  noGuess?: boolean;
}

type ParseStep = { ok: true; consumed: boolean } | { ok: false; message: string };
type ParseOutcome = { ok: true; args: ParsedOsArgs } | { ok: false; message: string };

/** Non-creating path function: computes the .osmos home without any side effects. */
function runtimeHomePath(env: EngineBootEnv): string {
  if (env.workloadName) {
    const runtime = env.LLAMACTL_RUNTIME_DIR
      ? join(env.LLAMACTL_RUNTIME_DIR, "workloads", env.workloadName)
      : workloadRuntimeDir(resolveEnv(), { name: env.workloadName });
    return join(runtime, ".osmos");
  }
  return join(env.LLAMACTL_RUNTIME_DIR ?? resolveEnv().LOCAL_AI_RUNTIME_DIR, ".osmos");
}

/** Creating version: ensures the workload runtime dir exists when needed, then returns the path. */
function runtimeHome(env: EngineBootEnv): string {
  if (env.workloadName && !env.LLAMACTL_RUNTIME_DIR) {
    ensureWorkloadRuntimeDir(resolveEnv(), { name: env.workloadName });
  }
  return runtimeHomePath(env);
}

function splitToken(raw: string): { token: string; hasInline: boolean; inline: string } {
  const eq = raw.indexOf("=");
  if (eq === -1) return { token: raw, hasInline: false, inline: "" };
  return { token: raw.slice(0, eq), hasInline: true, inline: raw.slice(eq + 1) };
}

function refusalKind(token: string): "owned" | "unsanctioned" | null {
  if (OWNED_FLAGS.has(token)) return "owned";
  if (
    token === "--overlay" ||
    token === "-m" ||
    token.startsWith("--model") ||
    token.startsWith("--eos") ||
    token.startsWith("--temperature")
  ) {
    return "unsanctioned";
  }
  return null;
}

function assignOsValue(parsed: ParsedOsArgs, name: string, value: string): void {
  switch (name) {
    case "picks":
      parsed.picks = value;
      break;
    case "dspark":
      parsed.dspark = value;
      break;
    case "budget":
      parsed.budget = value;
      break;
    case "max-context":
      parsed.maxContext = value;
      break;
    case "parallel":
      parsed.parallel = value;
      break;
    case "max-tokens":
      parsed.maxTokens = value;
      break;
  }
}

function applyOsFlag(
  token: string,
  name: string,
  hasInline: boolean,
  inline: string,
  next: string | undefined,
  parsed: ParsedOsArgs,
): ParseStep {
  if (name === "no-guess") {
    if (hasInline) return { ok: false, message: `malformed flag: ${token}` };
    parsed.noGuess = true;
    return { ok: true, consumed: false };
  }
  if (hasInline) {
    assignOsValue(parsed, name, inline);
    return { ok: true, consumed: false };
  }
  // A following flag is never a value: "--picks --no-guess" must be refused,
  // not silently paired, or the next setting is swallowed as a path.
  if (next === undefined || next.startsWith(OS_FLAG_PREFIX)) {
    return { ok: false, message: `malformed flag: ${token}` };
  }
  assignOsValue(parsed, name, next);
  return { ok: true, consumed: true };
}

function parseArg(
  extraArgs: readonly string[],
  index: number,
  parsed: ParsedOsArgs,
  seen: Set<string>,
): ParseStep {
  const raw = extraArgs[index];
  if (raw === undefined) return { ok: true, consumed: false };
  const { token, hasInline, inline } = splitToken(raw);
  const refusal = refusalKind(token);
  if (refusal === "owned") return { ok: false, message: `refused flag: ${token}` };
  if (refusal === "unsanctioned") {
    return { ok: false, message: `not an osmos-api setting: ${token}` };
  }
  if (!token.startsWith(OS_FLAG_PREFIX)) {
    return { ok: false, message: `not an osmos-api setting: ${raw}` };
  }
  if (!OS_FLAGS.has(token)) {
    return { ok: false, message: `not an osmos-api setting: ${token}` };
  }
  const name = token.slice(OS_FLAG_PREFIX.length);
  if (seen.has(name)) return { ok: false, message: `duplicate flag: ${token}` };
  seen.add(name);
  return applyOsFlag(token, name, hasInline, inline, extraArgs[index + 1], parsed);
}

function parseExtraArgs(extraArgs: readonly string[]): ParseOutcome {
  const parsed: ParsedOsArgs = {};
  const seen = new Set<string>();
  let skipNext = false;
  for (const index of extraArgs.keys()) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const step = parseArg(extraArgs, index, parsed, seen);
    if (!step.ok) return { ok: false, message: step.message };
    skipNext = step.consumed;
  }
  return { ok: true, args: parsed };
}

function osIntError(flag: string, value: string): string | null {
  if (!INT_FLAG_RE.test(value) || Number(value) > INT_MAX) {
    return `${flag} value must be an integer between 1 and ${String(INT_MAX)}`;
  }
  return null;
}

function budgetError(value: string | undefined): string | null {
  if (value === undefined || value === "auto") return null;
  const gib = Number(value);
  return BUDGET_GIB_RE.test(value) && Number.isFinite(gib) && gib > 0
    ? null
    : '--budget value must be a positive decimal number of GiB (e.g. 80 or 80.5) or "auto"';
}

// normalize keeps a trailing separator, so "sub/../" is "./": the models dir
// itself, which the launch preflight refuses via resolveAssetPath before a
// prior host is reaped.
function assetFlagError(flag: string, value: string | undefined): string | null {
  if (value === undefined) return null;
  if (value.trim() === "") return `${flag} must not be empty`;
  if (isAbsolute(value)) return null;
  const normalized = normalize(value);
  const lexical =
    normalized.length > 1 && normalized.endsWith(sep)
      ? normalized.slice(0, -sep.length)
      : normalized;
  if (lexical === "." || lexical === ".." || lexical.startsWith(`..${sep}`)) {
    return `${flag} path escapes models dir: ${value}`;
  }
  return null;
}

// #557: osmos-api 934b51b9 tools/api/main.c reads the tokenizer and
// general.architecture from the configured model file's own header (gguf_header).
// include/osmos/model/gguf.h opens a split model through its first shard and
// finds the siblings by name. So a later shard boots osmos-api into a startup
// failure after the prior host was reaped.
function splitShardError(rel: string): string | null {
  const base = basename(rel);
  const m = SPLIT_SHARD_RE.exec(base);
  if (m === null) return null;
  const index = Number(m[1]);
  const count = Number(m[2]);
  return index !== 1 || count < 1
    ? `libosmos requires the first shard of a split model (-00001-of-NNNNN): ${rel}`
    : null;
}

// Same lexical rule as assetFlagError, except absolute rels are refused too:
// resolveModelFile refuses them at launch, so validation must agree.
function modelRelError(rel: string): string | null {
  if (isAbsolute(rel)) return `hostedModel rel escapes models dir: ${rel}`;
  const lexical = normalize(rel);
  if (lexical === "." || lexical === ".." || lexical.startsWith(`..${sep}`)) {
    return `hostedModel rel escapes models dir: ${rel}`;
  }
  return null;
}

function validateOsValues(args: ParsedOsArgs): string | null {
  if (args.maxContext === undefined) return "--max-context is required";
  const ints: [string, string | undefined][] = [
    ["--max-context", args.maxContext],
    ["--parallel", args.parallel],
    ["--max-tokens", args.maxTokens],
  ];
  for (const [flag, value] of ints) {
    if (value !== undefined) {
      const error = osIntError(flag, value);
      if (error !== null) return error;
    }
  }
  const assets: [string, string | undefined][] = [
    ["--picks", args.picks],
    ["--dspark", args.dspark],
  ];
  for (const [flag, value] of assets) {
    const error = assetFlagError(flag, value);
    if (error !== null) return error;
  }
  return budgetError(args.budget);
}

function parseAndValidate(extraArgs: readonly string[]): ParseOutcome {
  const outcome = parseExtraArgs(extraArgs);
  if (!outcome.ok) return outcome;
  const error = validateOsValues(outcome.args);
  return error === null ? outcome : { ok: false, message: error };
}

// #557: osmos-api's /health {"status":"ok"} is the only endpoint that means
// "weights loaded and serving". A declared readiness may add conditions to it
// (extra expectJson keys), but a probe on /v1/models, on another status, or
// without the status-ok condition answers too early and must be refused.
function readinessError(readiness: ModelHostReadiness | undefined): string | null {
  if (readiness === undefined) return null;
  const status = readiness.expectStatus ?? 200;
  const addsOnly =
    readiness.path === "/health" && status === 200 && readiness.expectJson?.["status"] === "ok";
  return addsOnly
    ? null
    : 'libosmos readiness may only add to the built-in GET /health 200 {"status":"ok"} gate, not replace it';
}

// #557: osmos-api 934b51b9 tools/api/main.c builds the serve path as
// <dirname(readlink /proc/self/exe)>/osmos-serve and engine.c engine_start
// execv's it, so a missing sibling is an _exit(127) that lands only after the
// prior host was already reaped. --engine is adapter-owned, so the adapter has
// to check the sibling itself, on the resolved (symlink-followed) binary path.
function osmosServeRefusal(serve: string): string {
  return `libosmos requires an executable osmos-serve beside the resolved osmos-api binary (osmos-api execs it; --engine is adapter-owned): ${serve}`;
}

// #557: an osmos-api that is a directory or a non-executable file would fail at
// spawn, after the prior host was reaped, so the adapter refuses it on the same
// resolved (symlink-followed) path that osmos-serve is looked up beside.
function osmosApiRefusal(real: string): string {
  return `libosmos requires osmos-api to be an executable regular file (spawned as the host binary): ${real}`;
}

function osmosApiError(binary: string): string | null {
  let real: string;
  try {
    real = realpathSync(binary);
  } catch {
    // validateSpec already refused a binary that is not there at all, and a
    // dangling link fails existsSync, so nothing left to report here.
    return null;
  }
  try {
    // statSync follows a symlinked osmos-api, so an executable regular file
    // behind a link passes; a directory or a non-executable file is refused.
    if (!statSync(real).isFile()) return osmosApiRefusal(real);
    accessSync(real, constants.X_OK);
  } catch {
    return osmosApiRefusal(real);
  }
  return null;
}

function osmosServeError(binary: string): string | null {
  let real: string;
  try {
    real = realpathSync(binary);
  } catch {
    // validateSpec already refused a binary that is not there at all.
    return null;
  }
  const serve = join(dirname(real), "osmos-serve");
  try {
    // statSync follows a symlinked osmos-serve, so a regular file behind a link
    // passes; a directory, a dangling link or an absent file is refused.
    if (!statSync(serve).isFile()) return osmosServeRefusal(serve);
    accessSync(serve, constants.X_OK);
  } catch {
    return osmosServeRefusal(serve);
  }
  return null;
}

// Both host-binary checks in order: osmos-api itself first, then the osmos-serve
// sibling it execs, so a bad binary is refused before the prior host is reaped.
function hostBinaryError(binary: string): string | null {
  const apiErr = osmosApiError(binary);
  if (apiErr !== null) return apiErr;
  return osmosServeError(binary);
}

function validateArgsAndReadiness(
  spec: ModelHostSpecForEngine,
): { ok: true } | { ok: false; error: string } {
  const parsed = parseAndValidate(spec.extraArgs);
  if (!parsed.ok) return { ok: false, error: parsed.message };
  const readinessErr = readinessError(spec.readiness);
  if (readinessErr !== null) return { ok: false, error: readinessErr };
  return { ok: true };
}

function assetKindError(flag: string, resolved: string, value: string): string | null {
  const stats = statSync(resolved);
  if (flag === "--picks" && !stats.isFile()) {
    return `libosmos requires --picks to be a regular file (osmos-serve reads it as a ranking file): ${value}`;
  }
  if (flag === "--dspark" && !stats.isDirectory()) {
    return `libosmos requires --dspark to be a directory (osmos-serve loads the drafter from a directory): ${value}`;
  }
  return null;
}

function dsparkFilesError(resolved: string, value: string): string | null {
  for (const name of DSPARK_FILES) {
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(join(resolved, name));
    } catch {
      return `libosmos requires --dspark to contain a regular ${name} file (osmos-serve loads the DSpark drafter from dspark.json and dspark.bin): ${value}`;
    }
    if (!stats.isFile()) {
      return `libosmos requires --dspark to contain a regular ${name} file (osmos-serve loads the DSpark drafter from dspark.json and dspark.bin): ${value}`;
    }
  }
  return null;
}

function resolveAssetPath(modelsDir: string, value: string, flag: string): string {
  const root = resolve(modelsDir);
  const absolute = isAbsolute(value);
  const resolved = absolute ? normalize(value) : resolve(root, value);
  if (!absolute && !resolved.startsWith(`${root}${sep}`)) {
    throw new Error(`${flag} path escapes models dir: ${value}`);
  }
  // osmos-api 934b51b9 include/osmos/run/engine.h OsmosOptions and
  // tools/serve/main.c use --picks as a ranking file and --dspark as the
  // drafter directory; either asset missing or of the wrong kind would
  // otherwise boot osmos-api into a startup failure.
  if (!existsSync(resolved)) {
    throw new Error(`libosmos requires an existing ${flag} path: ${value}`);
  }
  const kindError = assetKindError(flag, resolved, value);
  if (kindError !== null) throw new Error(kindError);
  if (flag === "--dspark") {
    const filesError = dsparkFilesError(resolved, value);
    if (filesError !== null) throw new Error(filesError);
  }
  return resolved;
}

// #557: osmos-api 934b51b9 tools/api/dialect.c kDialects serves only exact
// architecture matches, and tools/api/main.c exits with "no chat dialect for
// its architecture" on anything else. A header that cannot be read is unknown
// and left to osmos-api.
function modelArchitectureError(fullPath: string, rel: string): string | null {
  const arch = readGgufArchitecture(fullPath);
  if (arch === null || OSMOS_DIALECT_ARCHITECTURES.includes(arch)) return null;
  return `libosmos requires a model whose GGUF general.architecture osmos-api has a chat dialect for (${OSMOS_DIALECT_ARCHITECTURES.join(", ")}): ${rel} declares ${JSON.stringify(arch)}`;
}

function resolveModelFile(modelsDir: string, rel: string): string {
  const root = resolve(modelsDir);
  const fullPath = resolve(root, rel);
  if (!fullPath.startsWith(`${root}${sep}`)) {
    throw new Error(`hostedModel rel escapes models dir: ${rel}`);
  }
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    throw new Error(`libosmos requires an existing model file: ${rel}`);
  }
  const archError = modelArchitectureError(fullPath, rel);
  if (archError !== null) throw new Error(archError);
  return fullPath;
}

// Only canonical decimals reach here: validateOsValues gated --budget, so
// Number() cannot widen "0x50" or "1e2" into osmos.json.
function budgetKey(args: ParsedOsArgs): [string, number] | null {
  if (args.budget === undefined || args.budget === "auto") return null;
  const gib = Number(args.budget);
  return [args.dspark !== undefined ? "drafted_budget_gib" : "budget_gib", gib];
}

function buildOsmosConfig(
  args: ParsedOsArgs,
  modelsDir: string,
  modelRel: string,
  fullPath: string,
): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    pack: basename(modelRel, ".gguf"),
    model: fullPath,
  };
  if (args.picks !== undefined) {
    cfg["picks"] = resolveAssetPath(modelsDir, args.picks, "--picks");
  }
  if (args.dspark !== undefined) {
    cfg["drafter"] = resolveAssetPath(modelsDir, args.dspark, "--dspark");
  }
  const budget = budgetKey(args);
  if (budget !== null) {
    const [key, gib] = budget;
    cfg[key] = gib;
  }
  cfg["max_context"] = Number(args.maxContext);
  if (args.parallel !== undefined) cfg["parallel"] = Number(args.parallel);
  if (args.maxTokens !== undefined) cfg["max_tokens"] = Number(args.maxTokens);
  if (args.noGuess === true) cfg["no_guess"] = true;
  return cfg;
}

/** Shared refusal message for symlinked or non-directory runtime dirs. */
function osmosDirRefusalMessage(home: string): string {
  return `libosmos refuses a symlinked or non-directory runtime dir: ${home}`;
}

/** Read-only check for a bad .osmos runtime dir. Returns null if OK, or an error message if invalid.
 *  Never creates, modifies or writes anything. */
function osmosHomeError(home: string): string | null {
  let st;
  try {
    st = lstatSync(home);
  } catch (error) {
    // ENOENT means prepareLaunch will create it, so that's OK.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    // Any other error (e.g., ENOTDIR) should be reported.
    return error instanceof Error ? error.message : String(error);
  }
  // Refuse symlinks and non-directories.
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return osmosDirRefusalMessage(home);
  }
  return null;
}

function ensureOsmosHome(home: string): void {
  let st;
  try {
    st = lstatSync(home);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(home, { recursive: true, mode: 0o700 });
    st = lstatSync(home);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(osmosDirRefusalMessage(home));
  }
  chmodSync(home, 0o700);
}

function writeOsmosJson(spec: ModelHostSpecForEngine, bootEnv: EngineBootEnv): void {
  const modelsDir = bootEnv.LLAMACTL_MODELS_DIR ?? bootEnv.LLAMA_CPP_MODELS;
  if (!modelsDir) {
    throw new Error("libosmos requires LLAMACTL_MODELS_DIR or LLAMA_CPP_MODELS");
  }
  const parsed = parseAndValidate(spec.extraArgs);
  if (!parsed.ok) throw new Error(`libosmos: ${parsed.message}`);

  const model = spec.hostedModels[0];
  if (model === undefined) throw new Error("hostedModels must have exactly one entry");
  const shardError = splitShardError(model.rel);
  if (shardError !== null) throw new Error(shardError);
  const fullPath = resolveModelFile(modelsDir, model.rel);

  const home = runtimeHome(bootEnv);
  ensureOsmosHome(home);

  const cfg = buildOsmosConfig(parsed.args, modelsDir, model.rel, fullPath);
  const configPath = join(home, "osmos.json");
  const body = `${JSON.stringify(cfg, null, 2)}\n`;
  const tmp = join(
    home,
    `.osmos.json.tmp-${String(process.pid)}-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, configPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
}

/**
 * Rewrite the greedy-only sampling fields of an OpenAI-style request body
 * in place for osmos-api, which answers 400 on a sampled temperature, top_p,
 * stop or n (see below). Returns the rewritten field names in the fixed
 * order temperature, top_p, stop, n; absent keys are never added and
 * already-greedy values are left untouched.
 *
 * osmos-api 934b51b9 tools/api/request.c samples these fields:
 * - `temperature`: rewritten to 0 only when the key is present, the value is
 *   not null, and the value !== 0. A non-number (e.g. `"0"`, `true`) counts
 *   as sampled and is rewritten.
 * - `top_p`: rewritten to 1 only when the key is present, the value is not
 *   null, and the value !== 1.
 * - `stop`: deleted only when the key is present, the value is not null, and
 *   it is not an empty array (`!(Array.isArray(v) && v.length === 0)`). A
 *   string or a non-empty array is still deleted.
 * - `n`: rewritten to 1 only when `typeof v === "number" &&
 *   Number.isInteger(v) && v !== 1`. Null, strings, booleans and fractional
 *   numbers are left untouched: osmos refuses only a JSON_INT other than "1".
 *
 * Null values, a null or empty stop list, and non-integer n are already
 * accepted by osmos-api and are left untouched.
 */
export function sanitizeLibosmosGreedyBody(body: Record<string, unknown>): string[] {
  const rewritten: string[] = [];
  if (
    Object.prototype.hasOwnProperty.call(body, "temperature") &&
    body["temperature"] !== null &&
    body["temperature"] !== 0
  ) {
    body["temperature"] = 0;
    rewritten.push("temperature");
  }
  if (
    Object.prototype.hasOwnProperty.call(body, "top_p") &&
    body["top_p"] !== null &&
    body["top_p"] !== 1
  ) {
    body["top_p"] = 1;
    rewritten.push("top_p");
  }
  if (
    Object.prototype.hasOwnProperty.call(body, "stop") &&
    body["stop"] !== null &&
    !(Array.isArray(body["stop"]) && body["stop"].length === 0)
  ) {
    delete body["stop"];
    rewritten.push("stop");
  }
  if (
    Object.prototype.hasOwnProperty.call(body, "n") &&
    typeof body["n"] === "number" &&
    Number.isInteger(body["n"]) &&
    body["n"] !== 1
  ) {
    body["n"] = 1;
    rewritten.push("n");
  }
  return rewritten;
}

// #557: the model file and the --picks/--dspark assets are resolved under the
// boot-env models root before startModelHost saves the manifest or reaps a
// prior host; prepareLaunch re-checks all of them. The .osmos runtime dir is
// also checked read-only here, matching the order in writeOsmosJson.
function launchPreflightError(spec: ModelHostSpecForEngine, env: EngineBootEnv): string | null {
  const modelsDir = env.LLAMACTL_MODELS_DIR ?? env.LLAMA_CPP_MODELS;
  if (!modelsDir) return "libosmos requires LLAMACTL_MODELS_DIR or LLAMA_CPP_MODELS";
  const parsed = parseAndValidate(spec.extraArgs);
  if (!parsed.ok) return `libosmos: ${parsed.message}`;
  const model = spec.hostedModels[0];
  if (model === undefined) return "hostedModels must have exactly one entry";
  try {
    resolveModelFile(modelsDir, model.rel);
    // Check .osmos runtime dir after resolving the model but before checking assets,
    // matching the order in writeOsmosJson: model, ensureOsmosHome, then assets.
    const home = runtimeHomePath(env);
    const homeErr = osmosHomeError(home);
    if (homeErr !== null) return homeErr;
    if (parsed.args.picks !== undefined) {
      resolveAssetPath(modelsDir, parsed.args.picks, "--picks");
    }
    if (parsed.args.dspark !== undefined) {
      resolveAssetPath(modelsDir, parsed.args.dspark, "--dspark");
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}

export const libosmosEngine: EngineAdapter = {
  name: "libosmos",

  validateSpec(spec) {
    if (
      !isAbsolute(spec.binary) ||
      basename(spec.binary) !== "osmos-api" ||
      !existsSync(spec.binary)
    ) {
      return {
        ok: false,
        error: "libosmos engine requires an existing absolute binary named osmos-api",
      };
    }
    if (spec.endpoint.host !== "127.0.0.1") {
      return { ok: false, error: "libosmos requires 127.0.0.1 endpoint" };
    }
    if (!Number.isFinite(spec.endpoint.port)) {
      return { ok: false, error: "libosmos requires a numeric endpoint port" };
    }
    if (spec.hostedModels.length !== 1) {
      return { ok: false, error: "libosmos hostedModels must have exactly one entry" };
    }
    const model = spec.hostedModels[0];
    if (model === undefined) {
      return { ok: false, error: "libosmos requires a hosted model" };
    }
    if (model.lora_path || model.dflash) {
      return {
        ok: false,
        error: "libosmos does not support LoRA or dflash settings",
      };
    }
    const base = basename(model.rel);
    if (!base.endsWith(".gguf")) {
      return { ok: false, error: "libosmos requires a .gguf model" };
    }
    const pack = base.slice(0, base.length - ".gguf".length);
    if (pack === "" || Buffer.byteLength(pack, "utf8") > PACK_MAX_BYTES) {
      return { ok: false, error: "libosmos model pack must be 1-63 bytes" };
    }
    const relError = modelRelError(model.rel);
    if (relError !== null) return { ok: false, error: relError };
    const shardError = splitShardError(model.rel);
    if (shardError !== null) return { ok: false, error: shardError };
    const args = validateArgsAndReadiness(spec);
    if (!args.ok) return args;
    const binaryError = hostBinaryError(spec.binary);
    if (binaryError !== null) return { ok: false, error: binaryError };
    return { ok: true };
  },

  preflightLaunch(spec, env) {
    const error = launchPreflightError(spec, env);
    return error === null ? { ok: true } : { ok: false, error };
  },

  prepareLaunch(spec, env) {
    return Promise.resolve().then(() => {
      writeOsmosJson(spec, env);
    });
  },

  buildBootCommand(spec, env) {
    // #557: osmos 934b51b9 — tools/api/engine.c execv runs osmos-serve with
    // osmos-api's env; tools/serve/main.c:117 only keeps conversation slots
    // when OSMOS_SLOT_KEEP != 0; main.c:59-64 defaults OSMOS_SLOT_DIR to
    // <dirname(--model)>/slots, inside the shared models root next to the
    // shards; include/osmos/serve/slots.h slots_create deletes another
    // identity's slots at start, so arms of one rel would delete each other's
    // kept conversations. The remote sanitizeChildEnv merge lets a spec.env
    // OSMOS_SLOT_DIR still win.
    const home = runtimeHome(env);
    return {
      binary: spec.binary,
      args: [
        "--config",
        join(home, "osmos.json"),
        "--host",
        spec.endpoint.host,
        "--port",
        String(spec.endpoint.port),
      ],
      envOverrides: { OSMOS_SLOT_DIR: join(home, "slots") },
    };
  },

  async probeReady(endpoint, timeoutMs, readiness) {
    const result = await pollUntilModelIds(endpoint, timeoutMs, readiness ?? OS_READINESS);
    return {
      ready: result.ready,
      modelIds: result.modelIds.map((id) =>
        id.startsWith(OS_ID_PREFIX) ? `${id.slice(OS_ID_PREFIX.length)}.gguf` : id,
      ),
    };
  },

  // #557: osmos 934b51b9 — tools/api/engine.c:156 fork()s osmos-serve and
  // :161 runs prctl(PR_SET_PDEATHSIG, SIGTERM) before :163 execv. There is no
  // setsid/setpgid, so osmos-serve stays in osmos-api's group. tools/api/main.c
  // installs no SIGTERM handler, so osmos-api exits at once while osmos-serve,
  // which holds the GPU weights, may still be exiting or ignoring TERM. A stop
  // must therefore wait for the whole group. If osmos-serve ever calls setsid,
  // this needs a pid-tracked teardown instead.
  async teardown(pid, identity) {
    await gracefulShutdownGroup(pid, undefined, identity);
  },
};
