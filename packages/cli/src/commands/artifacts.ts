import { nodeFacts } from "@llamactl/core";
import { type AgentBuildManifest, infraArtifactsFetch } from "@llamactl/remote";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, arch as nodeArch, platform as nodePlatform } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "../safe-fs.js";

/**
 * Oldest Bun `artifacts build-agent` compiles with. A compiled agent embeds
 * the Bun that built it, and Bun 1.3.14 cancels an AbortSignal.timeout
 * timer once its last abort listener is removed — so the llama.cpp wake
 * readiness deadline never fires in an agent built with it. Kept equal to
 * the `bun-version` pin in .github/workflows/check.yml and
 * release-agent.yml by test/artifacts-bun-floor.test.ts.
 */
export const MIN_BUILD_BUN_VERSION = "1.4.3";

export const AGENT_COMPILE_FLAGS = [
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
] as const;

/**
 * Client startup builds (#1656). `standard` is the default compile.
 * `bytecode` precompiles the bundle to JSC bytecode as an ESM module, which
 * skips parsing on every launch at the cost of a larger binary. It is opt-in
 * until the published startup report backs a default change.
 */
export const STARTUP_BUILDS = ["standard", "bytecode"] as const;
export type StartupBuild = (typeof STARTUP_BUILDS)[number];

export function startupCompileFlags(build: StartupBuild): readonly string[] {
  return build === "bytecode" ? ["--bytecode", "--format=esm"] : [];
}

const USAGE = `llamactl artifacts — manage pre-built llamactl-agent binaries

USAGE:
  llamactl artifacts list
  llamactl artifacts build-agent [--target=<platform>] [--startup=<build>] [--src=<path>] [--dir=<path>] [--sign=<identity>] [--allow-dirty]
  llamactl artifacts fetch [--version=<v>] [--target=<p>] [--repo=<owner/repo>] [--dir=<path>] [--verify-sig[=mode]]
  llamactl artifacts prune [--target=<p>] [--keep=<N>] [--dir=<path>] [--execute]
  llamactl artifacts show-path [--target=<platform>] [--dir=<path>]

Pre-built binaries live under <LLAMACTL_ARTIFACTS_DIR or
$DEV_STORAGE/artifacts or ~/.llamactl/artifacts>/agent/<platform>/
and are served by central's /artifacts/agent/<platform> endpoint.
build-agent lands each compile in <commit12>[-dirty]/ alongside a
manifest.json (platform, commit, dirty, sha256, builtAt, bun,
signIdentity); the \`current\` pointer file selects the served build
and the top-level llamactl-agent symlink follows it. fetch puts
GitHub releases under versions/<tag>/.

build-agent runs \`bun build --compile\` against packages/cli/src/bin.ts
to produce a self-contained binary. The compile uses the Bun running
llamactl (or \`bun\` on PATH when llamactl is itself a compiled binary)
and refuses one older than Bun ${MIN_BUILD_BUN_VERSION}, the version CI and
release-agent.yml pin: the binary embeds that Bun, and older ones break
AbortSignal.timeout deadlines in the agent. Works only from a source checkout;
pre-compiled llamactl binaries can't rebuild themselves. Pass --src to
override the source path when the heuristic (relative to this module's
own __dirname) doesn't find bin.ts.

When --sign=<identity> is set (or LLAMACTL_SIGN_IDENTITY is exported),
the produced binary is re-signed with macOS \`codesign\` after the
compile. Identity values match the codesign \`-s\` argument: an Apple
Development cert ("Apple Development: <email>"), a Developer ID
Application cert ("Developer ID Application: <name>"), or a SHA1
fingerprint. macOS TCC tracks the signing identity, not the binary
hash — once you've granted Files & Folders access once, all future
builds with the same identity inherit the grant. Without --sign,
Bun's ad-hoc signature is preserved (re-prompts every build).
The flag is silently ignored on non-darwin targets.

FLAGS:
  --target=<platform>   darwin-arm64 | darwin-x64 | linux-x64 |
                        linux-arm64. Default: the current host.
  --startup=<build>     build-agent only. Client startup build:
                        standard | bytecode. Default: standard.
                        bytecode adds \`--bytecode --format=esm\`, which
                        skips parsing at every launch and makes the
                        binary larger. The first launch of any new binary
                        stays slow on macOS while the OS checks the new
                        file; see docs/sandbox-client.md.
  --src=<path>          Path to packages/cli/src/bin.ts. Default: auto.
  --dir=<path>          Override the artifacts directory.
  --allow-dirty         build-agent only. Build from a tree with tracked
                        changes. Off by default: a stamped binary must map
                        to a known commit. Untracked files never count as
                        dirty (same as \`git describe --dirty\`).
  --sign=<identity>     macOS only: re-sign the produced binary with
                        \`codesign -s <identity>\`. Same value as
                        codesign's \`-s\` flag. Defaults from env
                        LLAMACTL_SIGN_IDENTITY when unset.
  --verify-sig[=mode]   fetch only. Cosign-keyless signature check:
                          best-effort (default when flag is bare) —
                            verify when .sig + .cert + cosign are
                            all present; skip silently otherwise.
                          require — fail if verification cannot be
                            completed.
                          skip (default) — never touch signatures.

  --keep=<N>            prune only. Versions to keep per platform.
                        Default 3. Active version never pruned.
  --execute             prune only. Without it, prune prints the
                        dry-run plan and exits 0.

EXAMPLES:
  llamactl artifacts list
  llamactl artifacts build-agent                       # current platform
  llamactl artifacts build-agent --target=linux-x64    # cross-compile
  llamactl artifacts build-agent --sign='Apple Development: alex@example.com'
  llamactl artifacts fetch --version=v0.4.0            # download from GitHub
  llamactl artifacts fetch --version=latest --target=linux-arm64
  llamactl artifacts prune                             # dry-run
  llamactl artifacts prune --keep=5 --execute          # actually delete
  llamactl artifacts show-path --target=linux-arm64
`;

export type Platform = "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64";
export const ALLOWED_PLATFORMS: Platform[] = [
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
];

export function currentPlatform(): Platform | null {
  const p = nodePlatform();
  const a = nodeArch();
  if (p === "darwin" && a === "arm64") return "darwin-arm64";
  if (p === "darwin" && a === "x64") return "darwin-x64";
  if (p === "linux" && a === "x64") return "linux-x64";
  if (p === "linux" && a === "arm64") return "linux-arm64";
  return null;
}

export function defaultArtifactsDir(): string {
  const override = process.env["LLAMACTL_ARTIFACTS_DIR"]?.trim();
  if (override) return override;
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- intentional ||: an empty-string DEV_STORAGE must fall back to the home dir.
  const base = process.env["DEV_STORAGE"]?.trim() || join(homedir(), ".llamactl");
  return join(base, "artifacts");
}

export function agentBinaryPath(platform: Platform, dir: string): string {
  return join(dir, "agent", platform, "llamactl-agent");
}

/**
 * Locate packages/cli/src/bin.ts relative to this module. Works for
 * `bun run` / `bun <abs-path>` invocations where import.meta.dir is
 * a real filesystem path — the typical source-checkout case. Fails
 * gracefully when llamactl is running as a bun-compile'd binary (no
 * source alongside the binary).
 */
export function resolveSourceDefault(): string | null {
  // import.meta.dir of this file is `.../packages/cli/src/commands`.
  // bin.ts sits one directory up.
  const candidate = resolve(import.meta.dir, "..", "bin.ts");
  return existsSync(candidate) ? candidate : null;
}

/** The Bun that will run `bun build --compile`, and its version. */
export interface BuildBun {
  path: string;
  /** null when the version could not be determined. */
  version: string | null;
}

const BUN_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Compare a Bun version against the build floor. Semver ordering: a
 * prerelease of the floor itself (1.4.3-canary.1) sorts below it and is
 * refused; a prerelease of a later version is accepted; build metadata is
 * ignored. An unknown or unparseable version (including a leading "v")
 * fails closed.
 */
export function checkBuildBunVersion(
  version: string | null,
  min: string = MIN_BUILD_BUN_VERSION,
): { ok: true } | { ok: false; reason: string } {
  const floor = BUN_VERSION_RE.exec(min);
  if (!floor) throw new Error(`invalid Bun floor ${min}`);
  const got = version === null ? null : BUN_VERSION_RE.exec(version.trim());
  if (!got) {
    return {
      ok: false,
      reason: `could not determine the version of the Bun that would compile (got ${JSON.stringify(version)}); the minimum is Bun ${min}`,
    };
  }
  for (let i = 1; i <= 3; i++) {
    const diff = Number(got[i]) - Number(floor[i]);
    if (diff !== 0) {
      return diff > 0
        ? { ok: true }
        : { ok: false, reason: `Bun ${String(version)} is older than the minimum Bun ${min}` };
    }
  }
  if (got[4] !== undefined) {
    return {
      ok: false,
      reason: `Bun ${String(version)} is a prerelease of the minimum Bun ${min}`,
    };
  }
  return { ok: true };
}

/**
 * Resolve the Bun that compiles the agent: the running Bun when llamactl
 * runs from source (so `/path/to/newer/bun run bin.ts artifacts build-agent`
 * really compiles with that Bun, whatever `bun` is first on PATH), else
 * `bun` on PATH with its version probed.
 */
export function resolveBuildBun(
  exec: (file: string, args: string[]) => string = defaultBuildExec,
): BuildBun {
  if (/^bun(?:\.exe)?$/i.test(basename(process.execPath))) {
    return { path: process.execPath, version: Bun.version };
  }
  try {
    return { path: "bun", version: exec("bun", ["--version"]).trim() };
  } catch {
    return { path: "bun", version: null };
  }
}

/** The refusal text for a Bun below the floor, or null when it may compile. */
export function buildBunRefusal(bun: BuildBun): string | null {
  const verdict = checkBuildBunVersion(bun.version);
  if (verdict.ok) return null;
  const head =
    bun.version !== null && BUN_VERSION_RE.test(bun.version.trim())
      ? `refusing to compile with Bun ${bun.version} (${bun.path}): the minimum is Bun ${MIN_BUILD_BUN_VERSION}, the version CI and release-agent.yml pin`
      : `refusing to compile: ${verdict.reason} (${bun.path})`;
  return (
    `${head}.\n` +
    "  The agent binary embeds the Bun that compiles it, and older Bun cancels an\n" +
    "  AbortSignal.timeout timer once its last abort listener is removed, so the\n" +
    "  llama.cpp wake readiness deadline never fires.\n" +
    `  Run with Bun ${MIN_BUILD_BUN_VERSION} or newer: \`bun upgrade\`, or invoke a newer Bun directly,\n` +
    `  e.g. \`~/.bun/versions/${MIN_BUILD_BUN_VERSION}/bun run packages/cli/src/bin.ts artifacts build-agent\`.`
  );
}

export interface BuildAgentBinaryDeps {
  exec?: (file: string, args: string[]) => string;
  spawn?: (cmd: string[]) => Promise<number>;
  now?: () => Date;
  /** Test seam for the codesign invocation (#744). */
  codesign?: (binaryPath: string, identity: string) => Promise<number>;
  /** Test seam: the Bun that compiles, and its version. */
  buildBun?: () => BuildBun;
}

export interface BuildAgentBinaryOptions {
  target: Platform;
  /** Path to packages/cli/src/bin.ts. null → no source checkout available. */
  src: string | null;
  /** Artifacts root. Binary lands at `<dir>/agent/<target>/llamactl-agent`. */
  dir: string;
  /**
   * codesign signing identity. When set on a darwin target, the
   * produced binary is re-signed with `codesign -s <identity>` after
   * the bun compile finishes. Defaults from `LLAMACTL_SIGN_IDENTITY`
   * env. Silently no-op on non-darwin targets (codesign is macOS-only).
   */
  signIdentity?: string;
  /**
   * Build from a dirty tree (tracked changes). Off by default: a stamped
   * binary must map to a known commit. Untracked files never count as
   * dirty (same as `git describe --dirty` and update/git.ts).
   */
  allowDirty?: boolean;
  /** Client startup build (#1656). Default: standard. */
  startupBuild?: StartupBuild;
  /** Test seams for the git probes, the compile spawn and the build clock. */
  deps?: BuildAgentBinaryDeps;
}

export interface BuildAgentBinaryResult {
  ok: boolean;
  /** Absolute path to the produced binary. Always set. */
  outPath: string;
  /** bun build --compile exit code; 0 on success. */
  code: number;
  /** Present when the build could not start (missing src). */
  reason?: string;
  /**
   * codesign exit code when --sign was used. 0 on success, omitted
   * when no signing was requested. Non-zero leaves the binary in
   * place with its bun ad-hoc signature; the build is still ok.
   */
  signCode?: number;
  /**
   * The build stamp baked into the binary via --define (#743). Present on
   * every ok result so callers (install-launchd, logs) can report which
   * commit + build time a binary carries.
   */
  stamp?: nodeFacts.CompiledBuildStamp;
  /**
   * The manifest written next to the versioned binary (#744). Present
   * once the compile succeeded and the manifest was published.
   */
  manifest?: AgentBuildManifest;
  /** `<commit12>[-dirty]` build dir name (#744). */
  buildName?: string;
}

const defaultBuildExec = (file: string, args: string[]): string =>
  execFileSync(file, args, {
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    timeout: 5000,
  });

const defaultBuildSpawn = (cmd: string[]): Promise<number> =>
  Bun.spawn({ cmd, stdout: "inherit", stderr: "inherit" }).exited;

type StampProbe = { ok: true; commit: string; dirty: boolean } | { ok: false; reason: string };

/**
 * Resolve the git commit + tracked-changes dirty flag for a source dir.
 * Untracked files never count as dirty (`--untracked-files=no`), matching
 * `git describe --dirty` and update/git.ts. A dirty tree is a refusal
 * unless `allowDirty` is set.
 */
function probeSourceStamp(
  sourceDir: string,
  exec: (file: string, args: string[]) => string,
  allowDirty: boolean,
): StampProbe {
  let commit = "";
  try {
    commit = exec("git", ["-C", sourceDir, "rev-parse", "HEAD"]).trim();
  } catch {
    return {
      ok: false,
      reason: `could not resolve the git commit of ${sourceDir} — build-agent stamps compiled binaries with the source commit; run from a git checkout or pass --src inside one`,
    };
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    return {
      ok: false,
      reason: `could not resolve the git commit of ${sourceDir} — build-agent stamps compiled binaries with the source commit; run from a git checkout or pass --src inside one`,
    };
  }
  const porcelain = exec("git", ["-C", sourceDir, "status", "--porcelain", "--untracked-files=no"]);
  const dirty = porcelain.trim() !== "";
  if (dirty && !allowDirty) {
    const preview = porcelain
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(0, 5)
      .join("\n");
    return {
      ok: false,
      reason:
        `refusing to build llamactl-agent from a dirty tree at ${sourceDir} (tracked changes: ${preview}): ` +
        "commit or stash them, or build with `llamactl artifacts build-agent --allow-dirty` " +
        "and install that binary with `llamactl agent install-launchd --binary <outPath>`",
    };
  }
  return { ok: true, commit, dirty };
}

/**
 * Shell out to `bun build --compile` to produce a self-contained
 * llamactl agent binary for `opts.target`. Extracted from the
 * `artifacts build-agent` CLI handler so Phase 3's `install-launchd`
 * can invoke the same build path without duplicating the flag surface.
 *
 * The binary is stamped with the source commit, a dirty flag (tracked
 * changes only) and the build time via `--define` (#743). A dirty tree is
 * refused unless `allowDirty` is set, so a stamped binary always maps to
 * a known commit — and the escape hatch is explicit at the call site
 * that installs it.
 *
 * Returns a structured result instead of writing to stderr; callers
 * decide how to surface failures. The bun subprocess still inherits
 * stdio so bun's own progress output reaches the operator.
 */
export async function buildAgentBinary(
  opts: BuildAgentBinaryOptions,
): Promise<BuildAgentBinaryResult> {
  const legacyPath = agentBinaryPath(opts.target, opts.dir);
  if (!opts.src) {
    return {
      ok: false,
      outPath: legacyPath,
      code: 1,
      reason:
        "could not locate packages/cli/src/bin.ts — pass --src=<path-to-source-repo>/packages/cli/src/bin.ts or re-run from a source checkout",
    };
  }

  const exec = opts.deps?.exec ?? defaultBuildExec;
  const spawn = opts.deps?.spawn ?? defaultBuildSpawn;
  const now = opts.deps?.now ?? ((): Date => new Date());
  const sourceDir = dirname(opts.src);

  const bun = (opts.deps?.buildBun ?? ((): BuildBun => resolveBuildBun(exec)))();
  const refusal = buildBunRefusal(bun);
  if (refusal !== null) {
    return { ok: false, outPath: legacyPath, code: 1, reason: refusal };
  }

  const probed = probeSourceStamp(sourceDir, exec, opts.allowDirty === true);
  if (!probed.ok) {
    return { ok: false, outPath: legacyPath, code: 1, reason: probed.reason };
  }

  const stamp: nodeFacts.CompiledBuildStamp = {
    commit: probed.commit,
    dirty: probed.dirty,
    builtAt: now().toISOString(),
  };

  const buildName = infraArtifactsFetch.agentBuildName(probed.commit, probed.dirty);
  const buildDir = infraArtifactsFetch.agentBuildDir(opts.target, buildName, opts.dir);
  const finalPath = infraArtifactsFetch.agentBuildBinaryPath(opts.target, buildName, opts.dir);
  mkdirSync(buildDir, { recursive: true });
  // Compile into a sibling temp file: a crashed or interrupted bun build
  // never leaves half-written bytes at the final path (#744).
  const tmpOut = join(
    buildDir,
    `llamactl-agent.partial-${String(process.pid)}-${String(Date.now())}`,
  );
  const cmd = [
    bun.path,
    "build",
    "--compile",
    ...AGENT_COMPILE_FLAGS,
    ...startupCompileFlags(opts.startupBuild ?? "standard"),
    `--target=bun-${opts.target}`,
    ...Object.entries(nodeFacts.buildStampDefines(stamp)).flatMap(([key, value]) => [
      "--define",
      `${key}=${value}`,
    ]),
    opts.src,
    "--outfile",
    tmpOut,
  ];
  const code = await spawn(cmd);
  if (code !== 0) {
    rmSync(tmpOut, { force: true });
    return { ok: false, outPath: finalPath, code };
  }
  if (!existsSync(tmpOut)) {
    return {
      ok: false,
      outPath: finalPath,
      code,
      reason: `bun build exited 0 but produced no binary at ${tmpOut}`,
    };
  }
  return await signAndPublish(opts, exec, tmpOut, finalPath, code, stamp, buildName);
}

/**
 * Sign the freshly-compiled temp binary (darwin + identity only), hash
 * the final bytes, rename it into the versioned build dir, then
 * publish manifest.json + the `current` pointer. Signing failures are
 * non-fatal (the bun ad-hoc signature survives); publish failures are
 * returned with the publish reason (#744).
 */
async function signAndPublish(
  opts: BuildAgentBinaryOptions,
  exec: (file: string, args: string[]) => string,
  tmpOut: string,
  finalPath: string,
  code: number,
  stamp: nodeFacts.CompiledBuildStamp,
  buildName: string,
): Promise<BuildAgentBinaryResult> {
  const identity = opts.signIdentity ?? process.env["LLAMACTL_SIGN_IDENTITY"] ?? "";
  const signer = opts.deps?.codesign ?? codesignBinary;
  const signCode =
    identity && opts.target.startsWith("darwin") ? await signer(tmpOut, identity) : undefined;
  const sha256 = createHash("sha256").update(readFileSync(tmpOut)).digest("hex");
  const manifest: AgentBuildManifest = {
    platform: opts.target,
    commit: stamp.commit,
    dirty: stamp.dirty,
    sha256,
    builtAt: stamp.builtAt,
    bun: resolveBunVersion(exec),
    signIdentity: signCode === 0 ? identity : null,
  };
  const published = infraArtifactsFetch.publishAgentBuild({
    artifactsDir: opts.dir,
    platform: opts.target,
    name: buildName,
    manifest,
    // publishAgentBuild stages the manifest before it renames the
    // binary into place, so the two land back to back (#744).
    stagedBinary: tmpOut,
  });
  if (!published.ok) {
    // No-op once the binary was renamed into place; drops the temp
    // file when publish refused before getting that far.
    rmSync(tmpOut, { force: true });
    return {
      ok: false,
      outPath: finalPath,
      code,
      ...(signCode !== undefined ? { signCode } : {}),
      reason: published.message,
      stamp,
      manifest,
      buildName,
    };
  }
  if (signCode !== undefined && signCode !== 0) {
    return {
      ok: true,
      outPath: finalPath,
      code,
      stamp,
      manifest,
      buildName,
      signCode,
      reason: `codesign exited ${String(signCode)} — binary still produced with bun ad-hoc signature`,
    };
  }
  return {
    ok: true,
    outPath: finalPath,
    code,
    stamp,
    manifest,
    buildName,
    ...(signCode !== undefined ? { signCode } : {}),
  };
}

function resolveBunVersion(exec: (file: string, args: string[]) => string): string {
  try {
    const probed = exec("bun", ["--version"]).trim();
    if (/^\d+\.\d+\.\d+/.test(probed)) return probed;
  } catch {
    // bun not on PATH (e.g. running from a compiled binary) — fall
    // through to the version of the runtime executing this code.
  }
  return Bun.version;
}

/**
 * Re-sign a binary with macOS `codesign`. Exported so callers (tests,
 * the agent-update push flow) can re-use the same invocation shape.
 *
 * `--force` overwrites the bun ad-hoc signature with the operator's
 * signing identity. `--timestamp=none` skips the trusted-timestamp
 * round-trip to Apple — fine for local dev where TCC just needs the
 * identity to match prior grants. Release/notarized builds should
 * drop the flag and use the signed-timestamp default.
 *
 * Returns the codesign exit code. macOS-only; calling this on Linux
 * (where `codesign` doesn't exist) will return a non-zero spawn-error
 * code rather than throwing.
 */
export async function codesignBinary(
  binaryPath: string,
  identity: string,
  run: (cmd: string[]) => Promise<number> = defaultCodesignRun,
): Promise<number> {
  return await run(codesignCommand(binaryPath, identity));
}

/**
 * The codesign argv. `--identifier llamactl-agent` is explicit so the
 * designated requirement (and with it TCC grant continuity) never
 * depends on the file name being signed — build-agent signs a
 * `llamactl-agent.partial-*` temp file before renaming it (#744).
 */
export function codesignCommand(binaryPath: string, identity: string): string[] {
  return [
    "codesign",
    "--force",
    "--sign",
    identity,
    "--identifier",
    "llamactl-agent",
    "--timestamp=none",
    binaryPath,
  ];
}

async function defaultCodesignRun(cmd: string[]): Promise<number> {
  const proc = Bun.spawn({ cmd, stdout: "inherit", stderr: "inherit" });
  return await proc.exited;
}

interface BuildFlags {
  target: Platform;
  src: string | null;
  dir: string;
  allowDirty?: boolean;
  signIdentity?: string;
  startupBuild: StartupBuild;
}

/** Apply one `--key=value` build-agent flag; returns the refusal text or null. */
function applyBuildFlag(flags: BuildFlags, key: string, value: string): string | null {
  switch (key) {
    case "target":
      if (!ALLOWED_PLATFORMS.includes(value as Platform)) {
        return `artifacts build-agent: unsupported --target ${value} (allowed: ${ALLOWED_PLATFORMS.join(", ")})`;
      }
      flags.target = value as Platform;
      return null;
    case "src":
      flags.src = value;
      return null;
    case "dir":
      flags.dir = value;
      return null;
    case "sign":
      flags.signIdentity = value;
      return null;
    case "startup":
      if (!STARTUP_BUILDS.includes(value as StartupBuild)) {
        return `artifacts build-agent: unsupported --startup ${value} (allowed: ${STARTUP_BUILDS.join(", ")})`;
      }
      flags.startupBuild = value as StartupBuild;
      return null;
    default:
      return `artifacts build-agent: unknown flag --${key}`;
  }
}

export function parseBuildFlags(argv: string[]): BuildFlags | { error: string } {
  const current = currentPlatform();
  const flags: BuildFlags = {
    target: current ?? "darwin-arm64",
    src: resolveSourceDefault(),
    dir: defaultArtifactsDir(),
    startupBuild: "standard",
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") return { error: "__help" };
    if (arg === "--allow-dirty") {
      flags.allowDirty = true;
      continue;
    }
    const eq = arg.indexOf("=");
    if (!arg.startsWith("--") || eq < 0) {
      return { error: `artifacts build-agent: flags must be --key=value (${arg})` };
    }
    const error = applyBuildFlag(flags, arg.slice(2, eq), arg.slice(eq + 1));
    if (error !== null) return { error };
  }
  return flags;
}

function writeStampLog(stamp: nodeFacts.CompiledBuildStamp): void {
  const short = stamp.commit.slice(0, 12);
  process.stderr.write(
    `artifacts build-agent: stamped ${short}${stamp.dirty ? "-dirty" : ""} built ${stamp.builtAt}\n`,
  );
}

function reportBuildFailure(result: BuildAgentBinaryResult): void {
  if (result.reason) {
    process.stderr.write(`artifacts build-agent: ${result.reason}\n`);
  } else {
    process.stderr.write(`artifacts build-agent: bun build exited ${String(result.code)}\n`);
  }
}

function reportBuildSuccess(
  result: BuildAgentBinaryResult,
  signIdentity: string | undefined,
): void {
  if (result.stamp) {
    writeStampLog(result.stamp);
  }
  process.stderr.write(`artifacts build-agent: wrote ${result.outPath}\n`);
  if (result.manifest) {
    process.stderr.write(`artifacts build-agent: sha256 ${result.manifest.sha256}\n`);
  }
  if (result.buildName) {
    process.stderr.write(`artifacts build-agent: current -> ${result.buildName}\n`);
  }
  if (result.signCode === 0) {
    const identity = signIdentity ?? process.env["LLAMACTL_SIGN_IDENTITY"];
    process.stderr.write(
      `artifacts build-agent: re-signed with codesign -s '${String(identity)}'\n`,
    );
  } else if (result.signCode !== undefined) {
    process.stderr.write(
      `artifacts build-agent: WARNING — codesign failed (exit ${String(result.signCode)}); ` +
        `binary still written but TCC will re-prompt on first removable-volume access\n`,
    );
  }
}

export async function runBuildAgent(
  argv: string[],
  deps: BuildAgentBinaryDeps = {},
): Promise<number> {
  const parsed = parseBuildFlags(argv);
  if ("error" in parsed) {
    if (parsed.error === "__help") {
      process.stdout.write(USAGE);
      return 0;
    }
    process.stderr.write(`${parsed.error}\n\n${USAGE}`);
    return 1;
  }
  if (!parsed.src) {
    process.stderr.write(
      "artifacts build-agent: could not locate packages/cli/src/bin.ts.\n" +
        "Running llamactl from a compiled binary? Use --src=<path-to-source-repo>/packages/cli/src/bin.ts,\n" +
        "or re-run from a source checkout.\n",
    );
    return 1;
  }
  // Resolve and check the compiling Bun once, before announcing a compile.
  const bun = (deps.buildBun ?? ((): BuildBun => resolveBuildBun(deps.exec)))();
  const refusal = buildBunRefusal(bun);
  if (refusal !== null) {
    process.stderr.write(`artifacts build-agent: ${refusal}\n`);
    return 1;
  }
  process.stderr.write(
    `artifacts build-agent: ${["bun build --compile", ...startupCompileFlags(parsed.startupBuild)].join(" ")} --target=bun-${parsed.target}\n` +
      `  startup: ${parsed.startupBuild}\n` +
      `  bun: ${bun.path} (${String(bun.version)})\n` +
      `  src: ${parsed.src}\n  dir: ${join(parsed.dir, "agent", parsed.target)}\n`,
  );
  const result = await buildAgentBinary({
    target: parsed.target,
    src: parsed.src,
    dir: parsed.dir,
    startupBuild: parsed.startupBuild,
    deps: { ...deps, buildBun: (): BuildBun => bun },
    ...(parsed.allowDirty === true ? { allowDirty: true } : {}),
    ...(parsed.signIdentity !== undefined ? { signIdentity: parsed.signIdentity } : {}),
  });
  if (!result.ok) {
    reportBuildFailure(result);
    return 1;
  }
  reportBuildSuccess(result, parsed.signIdentity);
  return 0;
}

function runList(argv: string[]): number {
  let dir = defaultArtifactsDir();
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      return 0;
    }
    const eq = arg.indexOf("=");
    if (arg.startsWith("--dir=") && eq >= 0) {
      dir = arg.slice(eq + 1);
      continue;
    }
    process.stderr.write(`artifacts list: unknown arg ${arg}\n`);
    return 1;
  }
  const versions = infraArtifactsFetch.listAgentVersions({ artifactsDir: dir });
  const rows: string[] = versions.map((v) =>
    formatListRow(v.target, v.tag, v.commit, v.bytes, v.path, v.active),
  );
  rows.push(
    ...collectLegacyRows(
      dir,
      versions.map((v) => v.target),
    ),
  );
  if (rows.length === 0) {
    process.stdout.write(`no agent binaries under ${dir}/agent/\n`);
    return 0;
  }
  for (const row of rows) {
    process.stdout.write(row);
  }
  return 0;
}

function formatListRow(
  target: string,
  tag: string,
  commit: string | undefined,
  bytes: number,
  path: string,
  active: boolean,
): string {
  const mb = (bytes / (1024 * 1024)).toFixed(1);
  const shortCommit = commit?.slice(0, 12) ?? "-";
  return `${active ? "*" : " "} ${target}\t${tag}\t${shortCommit}\t${mb} MB\t${path}\n`;
}

/** Rows for platforms with no versioned entries but a plain legacy
 *  top-level file (pre-#744 hosts). */
function collectLegacyRows(dir: string, coveredTargets: string[]): string[] {
  const covered = new Set(coveredTargets);
  const rows: string[] = [];
  for (const platform of ALLOWED_PLATFORMS) {
    if (covered.has(platform)) continue;
    const legacy = legacyTopLevelRow(platform, dir);
    if (legacy !== null) rows.push(legacy);
  }
  return rows;
}

/** A pre-#744 host may keep a plain (non-symlink) file at the
 *  top-level path; surface it as a `legacy` row so it's not invisible. */
function legacyTopLevelRow(platform: Platform, dir: string): string | null {
  const path = agentBinaryPath(platform, dir);
  try {
    if (lstatSync(path).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  return formatListRow(platform, "legacy", undefined, Bun.file(path).size, path, false);
}

interface ShowPathState {
  target: Platform | null;
  dir: string;
}

/** Apply one show-path arg; returns an exit code to propagate, or null to continue. */
function applyShowPathFlag(arg: string, state: ShowPathState): number | null {
  if (arg === "--help" || arg === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  const eq = arg.indexOf("=");
  if (eq < 0) {
    process.stderr.write(`artifacts show-path: unknown arg ${arg}\n`);
    return 1;
  }
  const key = arg.slice(2, eq);
  const value = arg.slice(eq + 1);
  if (key === "target") {
    if (!ALLOWED_PLATFORMS.includes(value as Platform)) {
      process.stderr.write(`artifacts show-path: unsupported --target ${value}\n`);
      return 1;
    }
    state.target = value as Platform;
    return null;
  }
  if (key === "dir") {
    state.dir = value;
    return null;
  }
  process.stderr.write(`artifacts show-path: unknown flag --${key}\n`);
  return 1;
}

function runShowPath(argv: string[]): number {
  const state: ShowPathState = { target: currentPlatform(), dir: defaultArtifactsDir() };
  for (const arg of argv) {
    const exit = applyShowPathFlag(arg, state);
    if (exit !== null) return exit;
  }
  if (!state.target) {
    process.stderr.write(
      `artifacts show-path: could not detect current platform (${nodePlatform()}/${nodeArch()}); pass --target=<p>.\n`,
    );
    return 1;
  }
  process.stdout.write(`${agentBinaryPath(state.target, state.dir)}\n`);
  return 0;
}

interface FetchFlags {
  version: string;
  target: string | undefined;
  repo: string;
  dir: string;
  verifySig: "skip" | "best-effort" | "require";
}

/** Apply one fetch arg; returns an exit code to propagate, or null to continue. */
function applyFetchFlag(arg: string, flags: FetchFlags): number | null {
  if (arg === "--help" || arg === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  // --verify-sig without a value means best-effort.
  if (arg === "--verify-sig") {
    flags.verifySig = "best-effort";
    return null;
  }
  const eq = arg.indexOf("=");
  if (!arg.startsWith("--") || eq < 0) {
    process.stderr.write(`artifacts fetch: flags must be --key=value (${arg})\n`);
    return 1;
  }
  const key = arg.slice(2, eq);
  const value = arg.slice(eq + 1);
  switch (key) {
    case "version":
      flags.version = value;
      return null;
    case "target":
      flags.target = value;
      return null;
    case "repo":
      flags.repo = value;
      return null;
    case "dir":
      flags.dir = value;
      return null;
    case "verify-sig":
      if (value !== "skip" && value !== "best-effort" && value !== "require") {
        process.stderr.write(
          `artifacts fetch: --verify-sig must be skip|best-effort|require (got ${value})\n`,
        );
        return 1;
      }
      flags.verifySig = value;
      return null;
    default:
      process.stderr.write(`artifacts fetch: unknown flag --${key}\n`);
      return 1;
  }
}

async function runFetch(argv: string[]): Promise<number> {
  const flags: FetchFlags = {
    version: "latest",
    target: (currentPlatform() as string | null) ?? undefined,
    repo: "frozename/llamactl",
    dir: defaultArtifactsDir(),
    verifySig: "skip",
  };
  for (const arg of argv) {
    const exit = applyFetchFlag(arg, flags);
    if (exit !== null) return exit;
  }
  if (!flags.target) {
    process.stderr.write(
      `artifacts fetch: could not detect current platform (${nodePlatform()}/${nodeArch()}); pass --target=<p>.\n`,
    );
    return 1;
  }
  process.stderr.write(`artifacts fetch: ${flags.repo} ${flags.version} → ${flags.target}\n`);
  const result = await infraArtifactsFetch.fetchAgentRelease({
    repo: flags.repo,
    version: flags.version,
    target: flags.target,
    artifactsDir: flags.dir,
    verifySig: flags.verifySig,
  });
  if (!result.ok) {
    process.stderr.write(`artifacts fetch: ${result.reason} — ${result.message}\n`);
    return 1;
  }
  const sig = result.signature;
  const sigLine =
    sig.verified === true
      ? `cosign:  verified (${sig.reason})`
      : sig.verified === false
        ? `cosign:  FAILED — ${sig.reason}`
        : `cosign:  skipped (${sig.reason})`;
  process.stdout.write(
    `${result.path}\n` +
      `  version: ${result.version}\n` +
      `  target:  ${result.target}\n` +
      `  size:    ${(result.bytes / (1024 * 1024)).toFixed(1)} MB\n` +
      `  sha256:  ${result.sha256}\n` +
      `  ${sigLine}\n`,
  );
  return 0;
}

interface PruneFlags {
  target: string | undefined;
  keep: number;
  dir: string;
  execute: boolean;
}

/** Apply one prune arg; returns an exit code to propagate, or null to continue. */
function applyPruneFlag(arg: string, flags: PruneFlags): number | null {
  if (arg === "--help" || arg === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (arg === "--execute") {
    flags.execute = true;
    return null;
  }
  const eq = arg.indexOf("=");
  if (!arg.startsWith("--") || eq < 0) {
    process.stderr.write(`artifacts prune: flags must be --key=value (${arg})\n`);
    return 1;
  }
  const key = arg.slice(2, eq);
  const value = arg.slice(eq + 1);
  switch (key) {
    case "target":
      if (!ALLOWED_PLATFORMS.includes(value as Platform)) {
        process.stderr.write(
          `artifacts prune: unsupported --target ${value} (allowed: ${ALLOWED_PLATFORMS.join(", ")})\n`,
        );
        return 1;
      }
      flags.target = value;
      return null;
    case "keep": {
      const n = Number.parseInt(value, 10);
      if (!Number.isFinite(n) || n < 0) {
        process.stderr.write(
          `artifacts prune: --keep must be a non-negative integer (got ${value})\n`,
        );
        return 1;
      }
      flags.keep = n;
      return null;
    }
    case "dir":
      flags.dir = value;
      return null;
    default:
      process.stderr.write(`artifacts prune: unknown flag --${key}\n`);
      return 1;
  }
}

function printPruneReport(
  result: ReturnType<typeof infraArtifactsFetch.pruneAgentArtifacts>,
  flags: PruneFlags,
): number {
  if (result.inspected.length === 0) {
    process.stdout.write(`no versioned agent artifacts under ${flags.dir}\n`);
    return 0;
  }
  process.stdout.write(
    `artifacts prune: ${String(result.inspected.length)} installed, keep=${String(flags.keep)}, ` +
      `${String(result.candidates.length)} candidate(s)${flags.execute ? "" : " (dry-run — pass --execute to remove)"}\n`,
  );
  for (const c of result.candidates) {
    const age = Math.max(0, Math.floor((Date.now() - c.mtimeMs) / 86400_000));
    const sizeMb = (c.bytes / (1024 * 1024)).toFixed(1);
    const mark = flags.execute
      ? result.removed.some((r) => r.path === c.path)
        ? "REMOVED"
        : "FAILED "
      : "WOULD  ";
    process.stdout.write(
      `  ${mark}\t${c.target}\t${c.tag}\t${sizeMb} MB\t${String(age)}d old\t${c.path}\n`,
    );
  }
  if (flags.execute && result.removed.length !== result.candidates.length) {
    process.stderr.write(
      `artifacts prune: ${String(result.candidates.length - result.removed.length)} candidate(s) could not be removed — inspect manually\n`,
    );
    return 1;
  }
  return 0;
}

function runPrune(argv: string[]): number {
  const flags: PruneFlags = {
    target: undefined,
    keep: 3,
    dir: defaultArtifactsDir(),
    execute: false,
  };
  for (const arg of argv) {
    const exit = applyPruneFlag(arg, flags);
    if (exit !== null) return exit;
  }
  const result = infraArtifactsFetch.pruneAgentArtifacts({
    artifactsDir: flags.dir,
    ...(flags.target !== undefined ? { target: flags.target } : {}),
    keep: flags.keep,
    execute: flags.execute,
  });
  return printPruneReport(result, flags);
}

export async function runArtifacts(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "list":
      return runList(rest);
    case "prune":
      return runPrune(rest);
    case "build-agent":
      return await runBuildAgent(rest);
    case "fetch":
      return await runFetch(rest);
    case "show-path":
      return runShowPath(rest);
    case undefined:
    case "--help":
    case "-h":
    case "help":
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`artifacts: unknown subcommand ${sub}\n\n${USAGE}`);
      return 1;
  }
}
