import type { ModelHostReadiness } from "@llamactl/core/engines/types";
import type { BigIntStats } from "node:fs";

import { server } from "@llamactl/core";
import { deriveOmlxCacheIdentity } from "@llamactl/core/engines/omlx-cache-identity";
import {
  OMLX_MODEL_SETTINGS_FILE,
  parseOmlxModelSettings,
} from "@llamactl/core/engines/omlx-model-settings";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { ConnectOmlxOwnerSocket } from "../residency/omlx-owner-socket.js";
import type { OmlxCheckpointFile } from "./omlx-checkpoint-cache.js";

import {
  createOmlxNativeClient,
  nativeBindingCurrent,
  type OmlxNativeBinding,
} from "../residency/engine-client.js";
import {
  createOmlxOwnerFetch,
  verifyOmlxOwnerAuthentication,
} from "../residency/omlx-owner-http.js";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "../safe-fs.js";

const MAX_FILES = 65_536;
const MAX_DEPTH = 32;
const CACHE_ENV = /^(?:PYTHON|LD_|DYLD_)/;
const STOCK_SHEBANG = /^#!(\/[^\s]+)\n/;
// Python installers use this trampoline when the interpreter path cannot fit a shebang.
const STOCK_SHELL_TRAMPOLINE = /^#!\/bin\/sh\n'''exec' '(\/[^'\r\n]+)' "\$0" "\$@"\n' '''\n/;
const STOCK_LAUNCHER_ENTRY =
  /^(?:# -\*- coding: utf-8 -\*-\n)?(?:import re\n)?import sys\nfrom omlx\.cli import main\nif __name__ == (?:'__main__'|"__main__"):\n/;
const STOCK_LAUNCHER_BODIES = new Set([
  "    sys.exit(main())",
  `    if sys.argv[0].endswith("-script.pyw"):
        sys.argv[0] = sys.argv[0][:-11]
    elif sys.argv[0].endswith(".exe"):
        sys.argv[0] = sys.argv[0][:-4]
    sys.exit(main())`,
  `    sys.argv[0] = re.sub(r'(-script\\.pyw|\\.exe)?$', '', sys.argv[0])
    sys.exit(main())`,
]);

const PROBE_RUNTIME = `
import importlib.metadata, importlib.util, json, os, site, sys
if sys.prefix == sys.base_prefix or site.ENABLE_USER_SITE:
    raise SystemExit(1)
engine = importlib.util.find_spec("omlx")
if engine is None or engine.origin is None:
    raise SystemExit(1)
for package in importlib.metadata.distributions():
    link = package.read_text("direct_url.json")
    if link and json.loads(link).get("dir_info", {}).get("editable"):
        if package.metadata["Name"].lower() != "omlx":
            raise SystemExit(1)
paths = set()
for path in sys.path:
    absolute = os.path.realpath(path or os.getcwd())
    if os.path.exists(absolute):
        paths.add(absolute)
print(json.dumps({
    "engine": os.path.dirname(engine.origin),
    "interpreter": sys.executable,
    "imports": sorted(paths),
    "version": sys.version,
}))
`;

const ProbeSchema = z.strictObject({
  engine: z.string().refine(isAbsolute),
  interpreter: z.string().refine(isAbsolute),
  imports: z.array(z.string().refine(isAbsolute)).min(1),
  version: z.string().min(1),
});

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function object(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("oMLX cache settings must be a JSON object");
  }
  return input as Record<string, unknown>;
}

function readSettings(path: string): Record<string, unknown> {
  const input = readOptional(path);
  return input === undefined ? {} : object(JSON.parse(input));
}

type ArtifactFile = (path: string, stat: BigIntStats, depth: number) => void;

function addGeneration(
  path: string,
  hash: ReturnType<typeof createHash>,
  remaining: { count: number },
  depth: number,
  onFile?: ArtifactFile,
): void {
  if (--remaining.count < 0 || depth > MAX_DEPTH) {
    throw new Error("oMLX cache inputs exceed the fingerprint limit");
  }
  const info = statSync(path, { bigint: true });
  const identity = [path, String(info.dev), String(info.ino), String(info.mode)];
  if (info.isDirectory()) {
    // Compiled Python bytecode can appear after the first start.
    hash.update(JSON.stringify(identity));
    for (const entry of readdirSync(path).sort()) {
      if (entry !== "__pycache__" && !entry.endsWith(".pyc")) {
        addGeneration(join(path, entry), hash, remaining, depth + 1, onFile);
      }
    }
  } else if (info.isFile()) {
    hash.update(
      JSON.stringify([...identity, String(info.size), String(info.mtimeNs), String(info.ctimeNs)]),
    );
    onFile?.(path, info, depth);
  } else {
    throw new Error("oMLX cache inputs must be regular files or directories");
  }
}

function digestGeneration(paths: readonly string[], onFile?: ArtifactFile): string {
  const hash = createHash("sha256");
  const remaining = { count: MAX_FILES };
  for (const path of paths) addGeneration(path, hash, remaining, 0, onFile);
  return hash.digest("hex");
}

export const OmlxLaunchBuildSchema = z.strictObject({
  version: z.string().min(1).max(512),
  paths: z.array(z.string().min(1).max(4096).refine(isAbsolute)).min(1).max(128),
  launcherGeneration: z.string().regex(/^[a-f0-9]{64}$/),
  slotAvailable: z.boolean(),
});
type InstalledBuild = z.infer<typeof OmlxLaunchBuildSchema>;

function inspectInstalledBuild(binary: string, env: NodeJS.ProcessEnv): InstalledBuild | undefined {
  if (!isAbsolute(binary) || Object.keys(env).some((key) => CACHE_ENV.test(key))) return undefined;
  const launcherFile = statSync(binary);
  if (!launcherFile.isFile() || launcherFile.size > 16_384) return undefined;
  const script = readFileSync(binary, "utf8");
  const trampoline = STOCK_SHELL_TRAMPOLINE.exec(script);
  const header = trampoline ?? STOCK_SHEBANG.exec(script);
  if (header === null) return undefined;
  const source = script.slice(header[0].length);
  const entry = STOCK_LAUNCHER_ENTRY.exec(source);
  if (entry === null || !STOCK_LAUNCHER_BODIES.has(source.slice(entry[0].length).trimEnd())) {
    return undefined;
  }
  const interpreter = header[1];
  if (
    interpreter === undefined ||
    dirname(interpreter) !== dirname(binary) ||
    !/^python\d*(?:\.\d+)?$/.test(basename(interpreter))
  )
    return undefined;
  const probe = ProbeSchema.parse(
    JSON.parse(
      execFileSync(interpreter, ["-B", "-c", PROBE_RUNTIME], {
        cwd: dirname(binary),
        encoding: "utf8",
        env,
        timeout: 3000,
        maxBuffer: 16_384,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ),
  );
  if (
    basename(probe.interpreter) !== basename(interpreter) ||
    realpathSync(dirname(probe.interpreter)) !== realpathSync(dirname(interpreter))
  )
    return undefined;
  const cliPath = join(probe.engine, "cli.py");
  const cli = readFileSync(cliPath, "utf8");
  const flags = ['"--paged-ssd-cache-dir"', '"--hf-cache"', '"--no-cache"'];
  if (!flags.every((flag) => cli.includes(flag))) return undefined;

  const venv = dirname(dirname(interpreter));
  const boundary = [binary, interpreter, join(venv, "pyvenv.cfg"), cliPath];
  if (trampoline !== null) boundary.push("/bin/sh");
  return {
    version: probe.version,
    paths: [...boundary, probe.engine, ...probe.imports],
    launcherGeneration: digestGeneration(boundary),
    slotAvailable: cli.includes('"--slot-save-path"'),
  };
}

function requireInstalledBuild(binary: string, env: NodeJS.ProcessEnv): InstalledBuild {
  let build: InstalledBuild | undefined;
  try {
    build = inspectInstalledBuild(binary, env);
  } catch {
    // Discard interpreter errors and environment-derived output.
  }
  if (build === undefined) {
    throw new Error("oMLX cache mode requires a supported Python launcher");
  }
  return build;
}

function argvValue(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  const value = index === -1 ? undefined : args[index + 1];
  if (value === undefined || !isAbsolute(value)) throw new Error(`oMLX cache requires ${flag}`);
  return value;
}

function digestModelArtifact(modelDir: string, modelId: string, onFile?: ArtifactFile): string {
  const names = readdirSync(modelDir);
  if (names.length !== 1 || names[0] !== modelId) {
    throw new Error("oMLX cache requires a single discoverable model");
  }
  return digestGeneration([join(modelDir, modelId)], onFile);
}

function effectiveCacheSettings(global: Record<string, unknown>): Record<string, unknown> {
  const cache = global["cache"] === undefined ? {} : object(global["cache"]);
  const layout = cache["gdn_snapshot_storage"];
  return {
    paged_cache_block_size: cache["paged_cache_block_size"] ?? 256,
    hot_cache_only: cache["hot_cache_only"] ?? false,
    gdn_snapshot_storage:
      layout === "auto" ? null : (layout ?? cache["gdn_ssd_split_enabled"] ?? null),
    gdn_sidecar_precision: cache["gdn_sidecar_precision"] ?? "fp32",
  };
}

function readModelSettings(base: string, modelId: string): Record<string, unknown> {
  const raw = readOptional(join(base, OMLX_MODEL_SETTINGS_FILE));
  if (raw === undefined) return {};
  const result = parseOmlxModelSettings(raw);
  if (!result.ok) throw new Error("oMLX cache model settings are unreadable");
  return Object.hasOwn(result.document.models, modelId)
    ? (result.document.models[modelId] ?? {})
    : {};
}

function protectedCacheDir(base: string, segments: readonly string[], create = true): string {
  let path = base;
  if (!lstatSync(base).isDirectory()) throw new Error("oMLX cache base must be a real directory");
  for (const segment of segments) {
    path = join(path, segment);
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw new Error("oMLX cache path must be a real directory");
  }
  return path;
}

function separatedSlots(args: readonly string[]): { slot: boolean; args: string[] } {
  const copy = [...args];
  const index = copy.findIndex(
    (arg) => arg === "--slot-save-path" || arg.startsWith("--slot-save-path="),
  );
  if (index === -1) return { slot: false, args: copy };
  copy.splice(index, copy[index] === "--slot-save-path" ? 2 : 1);
  return { slot: true, args: copy };
}

export interface OmlxCacheLaunch {
  binary: string;
  args: string[];
  slotSavePath: string | null;
  prefixCachePath?: string;
  build?: InstalledBuild;
  verifyCacheInputs?: () => void;
}

interface CacheInputs {
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  base: string;
  modelDir: string;
  modelId: string;
  cacheEpoch: number;
  slot: boolean;
}

function assertedGlobalSettings(base: string, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const global = readSettings(join(base, "settings.json"));
  if (global["slot_save_path"] || env["OMLX_SLOT_SAVE_PATH"]) {
    throw new Error(
      "oMLX managed cache requires slot storage to be declared with --slot-save-path",
    );
  }
  return global;
}

const DRAFT_SETTINGS = [
  ["dflash_enabled", "dflash_draft_model"],
  ["specprefill_enabled", "specprefill_draft_model"],
  ["vlm_mtp_enabled", "vlm_mtp_draft_model"],
] as const;

function cacheDraftGeneration(settings: Record<string, unknown>): string {
  const paths: string[] = [];
  for (const [enabled, draft] of DRAFT_SETTINGS) {
    const active = settings[enabled];
    if (active === undefined || active === false) continue;
    if (active !== true) throw new Error("oMLX cache requires a boolean draft setting");
    const path = settings[draft];
    if (typeof path !== "string" || !isAbsolute(path)) {
      throw new Error("oMLX cache requires a local speculative draft");
    }
    paths.push(path);
  }
  return digestGeneration(paths);
}

function cacheIdentity(input: CacheInputs, build: InstalledBuild): string | undefined {
  const { args, env, base, modelDir, modelId, cacheEpoch, slot } = input;
  const global = assertedGlobalSettings(base, env);
  if (readOptional(join(base, "model_profiles.json")) !== undefined) return undefined;

  const settings = readModelSettings(base, modelId);
  const tuning = createHash("sha256")
    .update(
      JSON.stringify([
        args,
        Object.entries(env).sort(),
        effectiveCacheSettings(global),
        cacheDraftGeneration(settings),
        // Slot saves also need the cache-neutral model settings to match.
        slot ? settings : null,
      ]),
    )
    .digest("hex");
  const derived = deriveOmlxCacheIdentity({
    modelId,
    engineBuild: `${build.version}:${digestGeneration(build.paths)}:${tuning}`,
    cacheEpoch,
    artifact: { path: join(modelDir, modelId), sha256: digestModelArtifact(modelDir, modelId) },
    settings,
  });
  return derived.ok ? derived.identity : undefined;
}

function readCacheIdentity(input: CacheInputs, build: InstalledBuild): string | undefined {
  try {
    return cacheIdentity(input, build);
  } catch {
    // An unknown generation cannot authorize reopening a prior disk cache.
    return undefined;
  }
}

export function prepareOmlxCacheLaunch(
  launch: { binary: string; args: readonly string[] },
  env: NodeJS.ProcessEnv,
  modelRel: string,
  cacheEpoch: number,
  recordedBuild?: InstalledBuild,
): OmlxCacheLaunch {
  const { binary, args: originalArgs } = launch;
  const { slot, args } = separatedSlots(originalArgs);
  const base = argvValue(args, "--base-path");
  assertedGlobalSettings(base, env);
  const modelDir = argvValue(args, "--model-dir");
  if (modelDir.includes(",")) {
    throw new Error("oMLX cache mode requires one model directory");
  }
  const build = recordedBuild ?? requireInstalledBuild(binary, env);
  const createPaths = recordedBuild === undefined;
  if (slot && !build.slotAvailable) {
    throw new Error("oMLX cache mode requires slot support for --slot-save-path");
  }
  const input = {
    args,
    env,
    base,
    modelDir,
    modelId: basename(modelRel),
    cacheEpoch,
    slot,
  };
  const identity = args.includes("--no-cache") ? undefined : readCacheIdentity(input, build);
  if (identity === undefined) {
    return {
      binary,
      build,
      args: [...args.filter((arg) => arg !== "--no-cache"), "--no-hf-cache", "--no-cache"],
      slotSavePath: null,
      verifyCacheInputs(): void {
        const current = requireInstalledBuild(binary, env);
        if (current.launcherGeneration !== build.launcherGeneration) {
          throw new Error("oMLX launcher changed before spawn");
        }
        assertedGlobalSettings(base, env);
      },
    };
  }

  const key = identity.slice("omlx-cache-v1:".length);
  const prefix = protectedCacheDir(base, ["cache-by-identity", key, "prefix"], createPaths);
  const slotSavePath = slot
    ? protectedCacheDir(base, ["cache-by-identity", key, "slots"], createPaths)
    : null;
  return {
    binary,
    args: [
      ...args,
      "--no-hf-cache",
      "--paged-ssd-cache-dir",
      prefix,
      ...(slotSavePath === null ? [] : ["--slot-save-path", slotSavePath]),
    ],
    slotSavePath,
    build,
    prefixCachePath: prefix,
    verifyCacheInputs(): void {
      if (readCacheIdentity(input, requireInstalledBuild(binary, env)) !== identity) {
        throw new Error("oMLX cache inputs changed before spawn");
      }
      protectedCacheDir(base, ["cache-by-identity", key, "prefix"], createPaths);
      if (slot) protectedCacheDir(base, ["cache-by-identity", key, "slots"], createPaths);
    },
  };
}

const nativeAuthSchema = z.object({
  api_key: z.null().optional(),
  secret_key: z.string().nullable().optional(),
  allow_unauthenticated_inference: z.literal(false).optional(),
  skip_api_key_verification: z.literal(false).optional(),
  sub_keys: z.array(z.never()).optional(),
});

function readPrivateNativeSettings(base: string): Record<string, unknown> {
  const owner = process.getuid?.();
  const dir = lstatSync(base);
  if (!dir.isDirectory() || dir.uid !== owner || (dir.mode & 0o077) !== 0) {
    throw new Error("oMLX native launch requires a private settings directory");
  }
  let fd: number;
  try {
    fd = openSync(
      join(base, "settings.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("oMLX native launch requires private settings");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== owner || (stat.mode & 0o077) !== 0) {
      throw new Error("oMLX native launch requires private settings");
    }
    try {
      return object(JSON.parse(readFileSync(fd, "utf8")));
    } catch {
      throw new Error("oMLX native launch could not read private settings");
    }
  } finally {
    closeSync(fd);
  }
}

export function prepareOmlxNativeAuth(
  base: string,
  env: NodeJS.ProcessEnv,
): {
  env: NodeJS.ProcessEnv;
  apiKey: string;
  signing: string;
  verify: () => boolean;
} {
  if (env["OMLX_API_KEY"] !== undefined || env["OMLX_SECRET_KEY"] !== undefined) {
    throw new Error("oMLX native launch owns its authentication environment");
  }
  const settings = readPrivateNativeSettings(base);
  if (!nativeAuthSchema.safeParse(settings["auth"] ?? {}).success) {
    throw new Error("oMLX native launch requires exclusive authentication");
  }
  const apiKey = randomBytes(32).toString("hex");
  const signingKey = randomBytes(32).toString("hex");
  // A missing signing key makes stock oMLX save all runtime settings, including
  // the environment-supplied inference key.
  const auth = {
    api_key: null,
    secret_key: signingKey,
    allow_unauthenticated_inference: false,
    skip_api_key_verification: false,
    sub_keys: [],
  };
  const pending = join(base, `.native-auth-${randomBytes(8).toString("hex")}.tmp`);
  try {
    writeFileSync(pending, JSON.stringify({ ...settings, auth }), { flag: "wx", mode: 0o600 });
    renameSync(pending, join(base, "settings.json"));
  } finally {
    rmSync(pending, { force: true });
  }
  return {
    env: { ...env, OMLX_API_KEY: apiKey, OMLX_SECRET_KEY: signingKey },
    apiKey,
    signing: createHash("sha256").update(signingKey).digest("hex"),
    verify(): boolean {
      try {
        const current = nativeAuthSchema.safeParse(readPrivateNativeSettings(base)["auth"]);
        return current.success && current.data.secret_key === signingKey;
      } catch {
        return false;
      }
    },
  };
}

export async function loadInitiallyOwnedOmlx({
  binding,
  apiKey,
  readiness,
  verifyReservation,
  connect,
  admitLoad,
  signal,
}: {
  binding: OmlxNativeBinding;
  apiKey: string;
  readiness: ModelHostReadiness;
  verifyReservation: () => boolean;
  connect: ConnectOmlxOwnerSocket;
  admitLoad: () => boolean;
  signal: AbortSignal;
}): Promise<boolean> {
  const { endpoint, modelId } = binding;
  const guardedBinding = {
    ...binding,
    stillCurrent: (pin): boolean =>
      !signal.aborted && binding.stillCurrent(pin) && verifyReservation(),
  } satisfies OmlxNativeBinding;
  const current = (): boolean => nativeBindingCurrent(guardedBinding, endpoint);
  if (
    !current() ||
    !(await verifyOmlxOwnerAuthentication({ endpoint, apiKey, modelId, signal, connect }))
  ) {
    return false;
  }
  const direct = createOmlxOwnerFetch(endpoint, { connect });
  const load = createOmlxOwnerFetch(endpoint, {
    async connect(signal) {
      const socket = await connect(signal);
      try {
        if (!admitLoad()) throw new Error("oMLX launch no longer has physical headroom");
        return socket;
      } catch (error) {
        socket.destroy();
        throw error;
      }
    },
  });
  const fetch = Object.assign(
    (input: Request | URL | string, init?: RequestInit): Promise<Response> =>
      current()
        ? (init?.method === "POST" ? load : direct)(input, {
            ...init,
            signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
          })
        : Promise.reject(new Error("oMLX native launch reservation is no longer current")),
    { preconnect: direct.preconnect },
  );

  // The initial launch already holds the full charge and has no serving route.
  const client = createOmlxNativeClient({
    endpoint,
    binding: guardedBinding,
    hostedRel: modelId,
    apiKey,
    readiness,
    activityObservable: true,
    fetch,
  });
  const result = await client.load();
  return (result.kind === "loaded" || result.kind === "already-loaded") && current();
}

function readExclusiveNativeModelSettings(base: string, modelId: string): Record<string, unknown> {
  const settings = readModelSettings(base, modelId);
  const global = readPrivateNativeSettings(base);
  const mcp = global["mcp"];
  if (
    settings["is_pinned"] === true ||
    settings["dflash_enabled"] === true ||
    (settings["ttl_seconds"] !== undefined && settings["ttl_seconds"] !== null) ||
    (mcp !== undefined && typeof object(mcp)["config_path"] === "string")
  ) {
    throw new Error("oMLX native launch cannot verify exclusive model activity");
  }
  return settings;
}

export function omlxOwnerBase(args: readonly string[]): string {
  return argvValue(args, "--base-path");
}

export function readOmlxOwnerLaunchInputs(
  launch: OmlxCacheLaunch,
  modelRel: string,
  reclaimCheckpointCache = false,
): {
  base: string;
  modelId: string;
  modelPath: string;
  artifactRevision: string;
  checkpointFiles: readonly OmlxCheckpointFile[];
  verify: () => boolean;
  digest: () => string | undefined;
} {
  const base = omlxOwnerBase(launch.args);
  const modelDir = argvValue(launch.args, "--model-dir");
  const modelId = basename(modelRel);
  const modelPath = join(modelDir, modelId);
  const settings = readExclusiveNativeModelSettings(base, modelId);
  const checkpointFiles: OmlxCheckpointFile[] = [];
  const artifactRevision = digestModelArtifact(
    modelDir,
    modelId,
    reclaimCheckpointCache && process.platform === "darwin"
      ? (path, stat, depth): void => {
          if (depth !== 1 || !path.endsWith(".safetensors")) return;
          try {
            // The staged model root is a trusted symlink. Each shard must be a regular leaf.
            if (!lstatSync(path).isFile()) return;
            checkpointFiles.push({
              path,
              generation: server.modelRunArtifactGenerationDigest(stat),
              bytes: stat.size,
            });
          } catch {
            // Checkpoint reclamation is advisory to the verified launch.
          }
        }
      : undefined,
  );
  const verify = (): boolean => {
    try {
      return (
        isDeepStrictEqual(readExclusiveNativeModelSettings(base, modelId), settings) &&
        digestModelArtifact(modelDir, modelId) === artifactRevision
      );
    } catch {
      return false;
    }
  };
  return {
    base,
    modelId,
    modelPath,
    artifactRevision,
    checkpointFiles,
    verify,
    digest(): string | undefined {
      try {
        const build = launch.build;
        if (build === undefined || readOptional(join(base, "model_profiles.json")) !== undefined)
          return undefined;
        const { auth: _auth, ...global } = readPrivateNativeSettings(base);
        if (!verify()) return undefined;
        return createHash("sha256")
          .update(
            JSON.stringify([
              launch.binary,
              launch.args,
              build,
              digestGeneration(build.paths),
              artifactRevision,
              global,
              settings,
              cacheDraftGeneration(settings),
            ]),
          )
          .digest("hex");
      } catch {
        return undefined;
      }
    },
  };
}

export function readOmlxOwnerSigningDigest(base: string): string | undefined {
  try {
    const auth = nativeAuthSchema.safeParse(readPrivateNativeSettings(base)["auth"]);
    const key = auth.success ? auth.data.secret_key : undefined;
    return key === undefined || key === null || !/^[a-f0-9]{64}$/.test(key)
      ? undefined
      : createHash("sha256").update(key).digest("hex");
  } catch {
    return undefined;
  }
}

export function prepareOmlxOwnerLaunch(
  launch: OmlxCacheLaunch,
  env: NodeJS.ProcessEnv,
  modelRel: string,
  reclaimCheckpointCache = false,
): ReturnType<typeof prepareOmlxNativeAuth> &
  Omit<ReturnType<typeof readOmlxOwnerLaunchInputs>, "verify" | "digest"> & {
    launchDigest: string | undefined;
    verifyLaunchInputs(): boolean;
    verifyLaunchDigest(): boolean;
  } {
  const { verify, digest, ...inputs } = readOmlxOwnerLaunchInputs(
    launch,
    modelRel,
    reclaimCheckpointCache,
  );
  const auth = prepareOmlxNativeAuth(inputs.base, env);
  const launchDigest = digest();
  return {
    ...inputs,
    ...auth,
    launchDigest,
    verifyLaunchInputs: () => auth.verify() && verify(),
    verifyLaunchDigest: () =>
      launchDigest !== undefined && auth.verify() && digest() === launchDigest,
  };
}
