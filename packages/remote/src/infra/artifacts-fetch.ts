import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "../safe-fs.js";
import {
  AGENT_BUILD_NAME_RE,
  agentBinaryPath,
  agentBuildBinaryPath,
  agentBuildDir,
  type AgentBuildManifest,
  agentBuildName,
  agentCurrentPointerPath,
  defaultArtifactsDir,
  readAgentBuildManifest,
  readCurrentAgentBuild,
} from "../server/artifacts.js";

// Re-export the #744 versioned-build helpers: the CLI reaches remote
// only via the infraArtifactsFetch namespace.
export {
  AGENT_BUILD_NAME_RE,
  agentBuildBinaryPath,
  agentBuildDir,
  agentBuildName,
  agentCurrentPointerPath,
  readAgentBuildManifest,
  readCurrentAgentBuild,
};
export type { AgentBuildManifest };

/**
 * Download an agent binary from a GitHub Release, verify its
 * SHA-256, and drop it at the path the central's /artifacts endpoint
 * expects.
 *
 * Injectable fetcher + clock — tests stub both so no CI run hits the
 * real github.com.
 */

export type ArtifactFetcher = (
  url: string,
  opts?: { accept?: string; timeoutMs?: number },
) => Promise<{
  ok: boolean;
  status: number;
  body: Uint8Array;
  text: () => string;
}>;

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
// a non-OK body only feeds a 300-char error message; keep a bounded prefix and release the rest (Part of #367)
const ARTIFACT_ERROR_BODY_MAX_BYTES = 4 * 1024;

async function defaultFetcher(
  url: string,
  opts?: { accept?: string; timeoutMs?: number },
): Promise<{
  ok: boolean;
  status: number;
  body: Uint8Array;
  text: () => string;
}> {
  const headers: Record<string, string> = {};
  if (opts?.accept) headers["accept"] = opts.accept;
  const token = process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"];
  if (token) headers["authorization"] = `Bearer ${token}`;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`artifact fetch: ${url} timed out after ${String(timeoutMs)}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
  let body: Uint8Array;
  if (res.ok) {
    body = new Uint8Array(await res.arrayBuffer());
  } else {
    body = await readCappedErrorBody(res);
  }
  return {
    ok: res.ok,
    status: res.status,
    body,
    text: () => new TextDecoder().decode(body),
  };
}

/** Read at most ARTIFACT_ERROR_BODY_MAX_BYTES from a non-OK response
 *  body, then cancel so the remainder is released instead of being
 *  buffered. A null body yields an empty Uint8Array. */
async function readCappedErrorBody(res: Response): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const kept: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = ARTIFACT_ERROR_BODY_MAX_BYTES - total;
      if (room <= 0) break;
      kept.push(value.byteLength > room ? value.slice(0, room) : value);
      total += Math.min(value.byteLength, room);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of kept) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const ALLOWED_TARGETS = new Set(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]);

export interface FetchAgentReleaseOptions {
  /** `owner/repo`, e.g. `frozename/llamactl`. */
  repo: string;
  /** `latest` or a `vX.Y.Z` tag. */
  version: string;
  /** Platform slug matching the server's allow-list. */
  target: string;
  /** Override the artifacts dir (tests). */
  artifactsDir?: string;
  fetcher?: ArtifactFetcher;
  /**
   * Cosign keyless signature verification (I.5.3).
   *
   *   - `'skip'` (default): do not touch signatures. Assets downloaded
   *     pass sha256 only.
   *   - `'best-effort'`: download the `.sig` + `.cert` files when
   *     present; if cosign is on PATH, verify; if anything is missing
   *     (signature not uploaded, cosign not installed), continue
   *     silently. Returns `signature: { verified: null, reason }` so
   *     callers can surface the why.
   *   - `'require'`: fail the fetch when verification can't be
   *     completed — missing asset, missing cosign, or verification
   *     mismatch. Returns `reason: 'sig-verify-failed'`.
   */
  verifySig?: "skip" | "best-effort" | "require";
  /** Override the cosign invocation — tests stub this. Receives the
   *  three paths (binary, sig, cert) + repo + tag and returns
   *  verification result. */
  cosignVerifier?: CosignVerifier;
  /** Timeout for the production GitHub fetcher. Default: 30s. */
  fetchTimeoutMs?: number;
}

export interface CosignVerifyInput {
  binaryPath: string;
  sigPath: string;
  certPath: string;
  repo: string;
  tag: string;
}

export type CosignVerifier = (
  input: CosignVerifyInput,
) => Promise<{ ok: true } | { ok: false; message: string }>;

export interface SignatureOutcome {
  /** true = cosign verified; false = cosign reported mismatch;
   *  null = verification skipped (missing assets, missing cosign,
   *  or --verify-sig=skip). */
  verified: boolean | null;
  /** Human-readable explanation — "not attempted", "cosign not on
   *  PATH", "verified", "mismatch: …". */
  reason: string;
}

export type FetchAgentReleaseResult =
  | {
      ok: true;
      version: string;
      target: string;
      path: string;
      sha256: string;
      bytes: number;
      signature: SignatureOutcome;
    }
  | {
      ok: false;
      reason:
        | "unknown-target"
        | "resolve-failed"
        | "asset-missing"
        | "download-failed"
        | "sha-mismatch"
        | "sig-verify-failed"
        | "pointer-update-failed";
      message: string;
      detail?: unknown;
    };

function sha256hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Parse a sha256-suffix line — CI emits two shapes:
 *   a) `<hex>  llamactl-agent-<target>\n`   (standard `shasum` output)
 *   b) `<hex>\n`                             (bare hex)
 * We accept both so operators hand-rolling checksums aren't locked
 * out of the verification path.
 */
export function parseShaLine(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^([0-9a-f]{64})\b/i.exec(trimmed);
  const hex = match?.[1];
  return hex ? hex.toLowerCase() : null;
}

async function resolveLatestTag(
  repo: string,
  fetcher: ArtifactFetcher,
): Promise<{ ok: true; tag: string } | { ok: false; message: string }> {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetcher(url, { accept: "application/vnd.github+json" });
  if (!res.ok) {
    return {
      ok: false,
      message: `GitHub API ${String(res.status)} for ${url}: ${res.text().slice(0, 300)}`,
    };
  }
  try {
    const parsed = JSON.parse(res.text()) as { tag_name?: unknown };
    if (typeof parsed.tag_name !== "string" || parsed.tag_name.length === 0) {
      return { ok: false, message: "GitHub latest release has no tag_name" };
    }
    return { ok: true, tag: parsed.tag_name };
  } catch (err) {
    return { ok: false, message: `malformed GitHub API response: ${(err as Error).message}` };
  }
}

/** Build the release-asset download URL for a given {tag, target}. */
export function agentAssetUrl(repo: string, tag: string, target: string): string {
  return `https://github.com/${repo}/releases/download/${tag}/llamactl-agent-${target}`;
}

export function agentAssetShaUrl(repo: string, tag: string, target: string): string {
  return `${agentAssetUrl(repo, tag, target)}.sha256`;
}

export function agentAssetSigUrl(repo: string, tag: string, target: string): string {
  return `${agentAssetUrl(repo, tag, target)}.sig`;
}

export function agentAssetCertUrl(repo: string, tag: string, target: string): string {
  return `${agentAssetUrl(repo, tag, target)}.cert`;
}

/**
 * Build the `--certificate-identity-regexp` value cosign expects for
 * release-agent.yml workflow runs. Keyed on `<owner>/<repo>` +
 * a trailing `vX.Y.Z` tag match.
 */
export function cosignIdentityRegex(repo: string): string {
  const escaped = repo.replaceAll(/[.\\+*?^$()[\]{}|]/g, "\\$&");
  return `^https://github\\.com/${escaped}/\\.github/workflows/release-agent\\.yml@refs/tags/v.+$`;
}

const COSIGN_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

/**
 * Default cosign verifier: spawns `cosign verify-blob` as a subprocess
 * with the keyless identity regex + OIDC issuer. Resolves with
 * `{ok: true}` on exit 0, `{ok: false, message}` otherwise. Captures
 * stderr so the operator sees the real failure reason.
 */
async function defaultCosignVerifier(
  input: CosignVerifyInput,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const proc = Bun.spawn({
      cmd: [
        "cosign",
        "verify-blob",
        "--certificate-identity-regexp",
        cosignIdentityRegex(input.repo),
        "--certificate-oidc-issuer",
        COSIGN_OIDC_ISSUER,
        "--signature",
        input.sigPath,
        "--certificate",
        input.certPath,
        input.binaryPath,
      ],
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    if (code === 0) return { ok: true };
    const stderr = await new Response(proc.stderr).text();
    return {
      ok: false,
      message: stderr.trim().slice(0, 500) || `cosign exited ${String(code)}`,
    };
  } catch (err) {
    return { ok: false, message: `cosign invocation failed: ${(err as Error).message}` };
  }
}

async function fetchAndVerifyAssets(
  binUrl: string,
  shaUrl: string,
  fetcher: ArtifactFetcher,
): Promise<
  | { ok: true; binBytes: Uint8Array; shaText: string; actualSha: string }
  | Extract<FetchAgentReleaseResult, { ok: false }>
> {
  let binRes: Awaited<ReturnType<ArtifactFetcher>>;
  let shaRes: Awaited<ReturnType<ArtifactFetcher>>;
  try {
    [binRes, shaRes] = await Promise.all([
      fetcher(binUrl, { accept: "application/octet-stream" }),
      fetcher(shaUrl, { accept: "text/plain" }),
    ]);
  } catch (err) {
    return { ok: false, reason: "download-failed", message: (err as Error).message };
  }
  if (!binRes.ok) {
    return {
      ok: false,
      reason: "asset-missing",
      message: `binary asset ${binUrl} returned ${String(binRes.status)}`,
      detail: { url: binUrl, status: binRes.status },
    };
  }
  if (!shaRes.ok) {
    return {
      ok: false,
      reason: "asset-missing",
      message: `sha256 asset ${shaUrl} returned ${String(shaRes.status)}`,
      detail: { url: shaUrl, status: shaRes.status },
    };
  }
  const expectedSha = parseShaLine(shaRes.text());
  if (!expectedSha) {
    return {
      ok: false,
      reason: "download-failed",
      message: `sha256 file content is not a valid hex hash`,
      detail: { body: shaRes.text().slice(0, 100) },
    };
  }
  const actualSha = sha256hex(binRes.body);
  if (actualSha !== expectedSha) {
    return {
      ok: false,
      reason: "sha-mismatch",
      message: `sha256 mismatch: expected ${expectedSha}, got ${actualSha}`,
      detail: { expected: expectedSha, actual: actualSha, bytes: binRes.body.length },
    };
  }
  return { ok: true, binBytes: binRes.body, shaText: shaRes.text(), actualSha };
}

export async function fetchAgentRelease(
  opts: FetchAgentReleaseOptions,
): Promise<FetchAgentReleaseResult> {
  if (!ALLOWED_TARGETS.has(opts.target)) {
    return {
      ok: false,
      reason: "unknown-target",
      message: `unknown --target ${opts.target} (allowed: ${[...ALLOWED_TARGETS].sort().join(", ")})`,
    };
  }
  const fetcher =
    opts.fetcher ??
    ((
      url: string,
      fetchOpts?: { accept?: string; timeoutMs?: number },
    ): ReturnType<ArtifactFetcher> =>
      defaultFetcher(url, {
        ...fetchOpts,
        ...((fetchOpts?.timeoutMs ?? opts.fetchTimeoutMs) !== undefined
          ? { timeoutMs: fetchOpts?.timeoutMs ?? opts.fetchTimeoutMs }
          : {}),
      }));

  let tag = opts.version;
  if (tag === "latest") {
    const resolved = await resolveLatestTag(opts.repo, fetcher);
    if (!resolved.ok) {
      return { ok: false, reason: "resolve-failed", message: resolved.message };
    }
    tag = resolved.tag;
  }

  const binUrl = agentAssetUrl(opts.repo, tag, opts.target);
  const shaUrl = agentAssetShaUrl(opts.repo, tag, opts.target);

  const assetResult = await fetchAndVerifyAssets(binUrl, shaUrl, fetcher);
  if (!assetResult.ok) return assetResult;
  const { binBytes, shaText, actualSha } = assetResult;

  const artifactsDir = opts.artifactsDir ?? defaultArtifactsDir();
  const topLevelPath = agentBinaryPath(opts.target, artifactsDir);
  const versionDir = agentVersionDir(opts.target, tag, artifactsDir);
  const versionedBin = join(versionDir, "llamactl-agent");
  mkdirSync(versionDir, { recursive: true });
  writeFileSync(versionedBin, binBytes);
  try {
    chmodSync(versionedBin, 0o755);
  } catch {
    // best-effort on platforms where chmod is a no-op
  }
  // Also write the sha alongside so operators can re-verify later
  // with `shasum -a 256 -c`.
  writeFileSync(`${versionedBin}.sha256`, shaText.endsWith("\n") ? shaText : `${shaText}\n`);

  const verifyMode = opts.verifySig ?? "skip";
  const signature = await maybeVerifySignature({
    mode: verifyMode,
    repo: opts.repo,
    tag,
    target: opts.target,
    binaryPath: versionedBin,
    fetcher,
    cosignVerifier: opts.cosignVerifier ?? defaultCosignVerifier,
  });

  if (verifyMode === "require" && signature.verified !== true) {
    return {
      ok: false,
      reason: "sig-verify-failed",
      message: `signature verification failed: ${signature.reason}`,
      detail: signature,
    };
  }

  // Atomic symlink flip: the top-level `llamactl-agent` always
  // points at the current version. Legacy non-symlink binaries at
  // that path are preserved by renaming them to `.legacy-<mtime>`
  // once so operators can recover if they need to; we only do this
  // the first time we see a plain file there.
  const linked = linkCurrentVersion(topLevelPath, versionedBin);
  if (!linked.ok) {
    return {
      ok: false,
      reason: "pointer-update-failed",
      message: linked.message,
      detail: { topLevelPath, versionedBin },
    };
  }
  // A fetched release is the served entrypoint now; a stale `current`
  // pointer from an older build must not shadow it (#744).
  rmSync(agentCurrentPointerPath(opts.target, artifactsDir), { force: true });

  return {
    ok: true,
    version: tag,
    target: opts.target,
    path: versionedBin,
    sha256: actualSha,
    bytes: binBytes.length,
    signature,
  };
}

/** Root of the versioned layout for one platform. */
export function agentPlatformDir(platform: string, artifactsDir: string): string {
  return join(artifactsDir, "agent", platform);
}

/** Directory holding all versioned binaries for one platform. */
export function agentVersionsRoot(platform: string, artifactsDir: string): string {
  return join(agentPlatformDir(platform, artifactsDir), "versions");
}

/** Directory for one (platform, tag) pair. Tag is sanitized so
 *  path-traversal in the version string is impossible — only
 *  `[A-Za-z0-9._+-]` is kept; everything else becomes `_`. */
export function agentVersionDir(platform: string, tag: string, artifactsDir: string): string {
  const safe = tag.replaceAll(/[^A-Za-z0-9._+-]/g, "_");
  return join(agentVersionsRoot(platform, artifactsDir), safe);
}

/**
 * Point the top-level `<platform>/llamactl-agent` path at the
 * freshly-downloaded versioned binary. Replaces an existing symlink
 * atomically; an existing regular file (legacy layout, or output of
 * `artifacts build-agent`) is replaced outright — operators can
 * always re-fetch. Falls back to a byte-copy on platforms where
 * symlinks aren't available.
 */
function linkCurrentVersion(
  topLevel: string,
  target: string,
): { ok: true } | { ok: false; message: string } {
  mkdirSync(dirname(topLevel), { recursive: true });
  const info = lstatSafe(topLevel);
  if (info) {
    try {
      unlinkSync(topLevel);
    } catch {
      /* ignore */
    }
  }
  try {
    symlinkSync(target, topLevel);
    return { ok: true };
  } catch (symlinkErr) {
    // Fallback — copy the bytes.
    try {
      writeFileSync(topLevel, readFileSync(target));
      try {
        chmodSync(topLevel, 0o755);
      } catch {
        /* ignore */
      }
      return { ok: true };
    } catch (copyErr) {
      return {
        ok: false,
        message: `failed to update top-level pointer ${topLevel}: symlink failed (${(symlinkErr as Error).message}); copy failed (${(copyErr as Error).message})`,
      };
    }
  }
}

function lstatSafe(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

export interface PublishAgentBuildInput {
  artifactsDir: string;
  platform: string;
  /** `<commit12>[-dirty]` — must match AGENT_BUILD_NAME_RE. */
  name: string;
  manifest: AgentBuildManifest;
  /**
   * A freshly-compiled binary sitting outside its final path (a temp
   * file in the build dir). When set, the manifest is staged under a
   * temp name first and the two renames run back to back: binary,
   * then manifest. Omit when the binary already sits at
   * `<name>/llamactl-agent`.
   */
  stagedBinary?: string;
}

export type PublishAgentBuildResult = { ok: true } | { ok: false; message: string };

/**
 * Publish a compiled build into `agent/<platform>/<name>/`: stage
 * `manifest.json` under a temp name, rename the staged binary (if any)
 * and then the manifest into place, flip the top-level binary link,
 * then write the `current` pointer last (also atomically) so a reader
 * can never observe a pointer naming an incompletely published build.
 * A failed relink leaves `current` untouched (#744).
 *
 * A same-name rebuild replaces a binary that may be served right now;
 * the GET handler hashes the bytes it serves and refuses to pair them
 * with a manifest whose sha256 differs, so the two-rename gap can
 * never yield new bytes with an old `x-sha256`.
 */
export function publishAgentBuild(input: PublishAgentBuildInput): PublishAgentBuildResult {
  if (!AGENT_BUILD_NAME_RE.test(input.name)) {
    return {
      ok: false,
      message: `invalid build name ${input.name} — expected <commit12> or <commit12>-dirty`,
    };
  }
  const buildBinary = agentBuildBinaryPath(input.platform, input.name, input.artifactsDir);
  const source = input.stagedBinary ?? buildBinary;
  if (!existsSync(source)) {
    return { ok: false, message: `build binary is missing at ${source}` };
  }
  const buildDirectory = agentBuildDir(input.platform, input.name, input.artifactsDir);
  const manifestTmp = join(
    buildDirectory,
    `manifest.json.partial-${String(process.pid)}-${String(Date.now())}`,
  );
  writeFileSync(manifestTmp, `${JSON.stringify(input.manifest, null, 2)}\n`);
  if (input.stagedBinary !== undefined) {
    renameSync(input.stagedBinary, buildBinary);
  }
  renameSync(manifestTmp, join(buildDirectory, "manifest.json"));
  const linked = linkCurrentVersion(
    agentBinaryPath(input.platform, input.artifactsDir),
    buildBinary,
  );
  if (!linked.ok) {
    return { ok: false, message: linked.message };
  }
  const pointerTmp = join(
    agentPlatformDir(input.platform, input.artifactsDir),
    `current.partial-${String(process.pid)}-${String(Date.now())}`,
  );
  writeFileSync(pointerTmp, `${input.name}\n`);
  renameSync(pointerTmp, agentCurrentPointerPath(input.platform, input.artifactsDir));
  return { ok: true };
}

interface MaybeVerifyOptions {
  mode: "skip" | "best-effort" | "require";
  repo: string;
  tag: string;
  target: string;
  binaryPath: string;
  fetcher: ArtifactFetcher;
  cosignVerifier: CosignVerifier;
}

async function maybeVerifySignature(opts: MaybeVerifyOptions): Promise<SignatureOutcome> {
  if (opts.mode === "skip") {
    return { verified: null, reason: "verification skipped (--verify-sig not set)" };
  }
  const sigUrl = agentAssetSigUrl(opts.repo, opts.tag, opts.target);
  const certUrl = agentAssetCertUrl(opts.repo, opts.tag, opts.target);
  const [sigRes, certRes] = await Promise.all([
    opts.fetcher(sigUrl, { accept: "application/octet-stream" }),
    opts.fetcher(certUrl, { accept: "application/octet-stream" }),
  ]);
  if (!sigRes.ok || !certRes.ok) {
    return {
      verified: null,
      reason: `signature assets missing (.sig=${String(sigRes.status)} .cert=${String(certRes.status)})`,
    };
  }
  const sigPath = `${opts.binaryPath}.sig`;
  const certPath = `${opts.binaryPath}.cert`;
  writeFileSync(sigPath, sigRes.body);
  writeFileSync(certPath, certRes.body);
  const result = await opts.cosignVerifier({
    binaryPath: opts.binaryPath,
    sigPath,
    certPath,
    repo: opts.repo,
    tag: opts.tag,
  });
  if (result.ok) {
    return { verified: true, reason: "cosign verify-blob succeeded" };
  }
  return { verified: false, reason: result.message };
}

// Re-export for the CLI module's Map-based Set membership check.
export function isKnownAgentTarget(target: string): boolean {
  return ALLOWED_TARGETS.has(target);
}

// Helper for building the `--dir` path display string on the CLI.
export { join as joinPath };

/* -------------------------------------------------------------------------- *
 *  Prune (I.5.4)
 * -------------------------------------------------------------------------- */

export interface InstalledAgentVersion {
  target: string;
  tag: string;
  path: string;
  bytes: number;
  /** Filesystem mtime, ms since epoch. */
  mtimeMs: number;
  /** `true` when this version is the served one: the build named by
   *  the `current` pointer, or — without a pointer — the version the
   *  top-level symlink resolves to. Pruning never deletes it. */
  active: boolean;
  /** `"release"` = fetched under `versions/<tag>/`; `"build"` = a
   *  per-commit compile at `<platform>/<commit12>[-dirty]/` (#744). */
  kind: "release" | "build";
  /** Full 40-hex commit — builds whose manifest is valid only. */
  commit?: string;
  /** Hex sha256 — builds whose manifest is valid only. */
  sha256?: string;
}

export interface ListAgentVersionsOptions {
  /** Override the artifacts dir. */
  artifactsDir?: string;
  /** Restrict to one platform. Default: all four known targets. */
  target?: string;
}

/**
 * Enumerate every versioned agent binary per platform: fetched
 * releases under `versions/<tag>/` plus per-commit build dirs matching
 * AGENT_BUILD_NAME_RE (#744). Omits the legacy top-level
 * `<platform>/llamactl-agent` path — that's tracked via `active` on
 * the matching entry. Sorted by kind, then tag.
 */
export function listAgentVersions(opts: ListAgentVersionsOptions = {}): InstalledAgentVersion[] {
  const artifactsDir = opts.artifactsDir ?? defaultArtifactsDir();
  const platforms = opts.target ? [opts.target] : Array.from(ALLOWED_TARGETS).sort();
  const out: InstalledAgentVersion[] = [];
  for (const target of platforms) {
    const entries = [
      ...collectReleaseVersions(target, artifactsDir),
      ...collectBuildVersions(target, artifactsDir),
    ];
    markActiveVersions(entries, target, artifactsDir);
    entries.sort((a, b) =>
      a.kind === b.kind ? a.tag.localeCompare(b.tag) : a.kind.localeCompare(b.kind),
    );
    out.push(...entries);
  }
  return out;
}

function collectReleaseVersions(target: string, artifactsDir: string): InstalledAgentVersion[] {
  const versionsRoot = agentVersionsRoot(target, artifactsDir);
  if (!existsSync(versionsRoot)) return [];
  const out: InstalledAgentVersion[] = [];
  for (const tag of readdirSync(versionsRoot)) {
    const bin = join(versionsRoot, tag, "llamactl-agent");
    if (!existsSync(bin)) continue;
    const stat = statSync(bin);
    out.push({
      target,
      tag,
      path: bin,
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      active: false,
      kind: "release",
    });
  }
  return out;
}

function collectBuildVersions(target: string, artifactsDir: string): InstalledAgentVersion[] {
  const root = agentPlatformDir(target, artifactsDir);
  if (!existsSync(root)) return [];
  const out: InstalledAgentVersion[] = [];
  for (const name of readdirSync(root)) {
    if (!AGENT_BUILD_NAME_RE.test(name)) continue;
    const bin = agentBuildBinaryPath(target, name, artifactsDir);
    if (!existsSync(bin)) continue;
    const stat = statSync(bin);
    const manifest = readAgentBuildManifest(target, name, artifactsDir);
    out.push({
      target,
      tag: name,
      path: bin,
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      active: false,
      kind: "build",
      ...(manifest ? { commit: manifest.commit, sha256: manifest.sha256 } : {}),
    });
  }
  return out;
}

/**
 * Active rule (#744): a valid `current` pointer names a build and
 * marks exactly that entry active; without one, the top-level
 * symlink's tag decides, for both kinds.
 */
function markActiveVersions(
  entries: InstalledAgentVersion[],
  target: string,
  artifactsDir: string,
): void {
  const current = readCurrentAgentBuild(target, artifactsDir);
  if (current?.ok === true) {
    for (const entry of entries) {
      entry.active = entry.kind === "build" && entry.tag === current.name;
    }
    return;
  }
  const activeTag = resolveActiveVersionTag(target, artifactsDir);
  for (const entry of entries) {
    entry.active = entry.tag === activeTag;
  }
}

/** Resolve the top-level symlink back to its tag, or null if the
 *  symlink is missing / points outside `versions/`. */
function resolveActiveVersionTag(target: string, artifactsDir: string): string | null {
  const topLevel = agentBinaryPath(target, artifactsDir);
  const info = lstatSafe(topLevel);
  if (!info) return null;
  if (!info.isSymbolicLink()) return null;
  let pointer: string;
  try {
    pointer = readlinkSync(topLevel);
  } catch {
    return null;
  }
  // pointer may be absolute or relative; either way the last two
  // segments of a valid target are `<tag>/llamactl-agent`.
  const segments = pointer.split(/[\\/]/).filter(Boolean);
  if (segments.length < 2) return null;
  const last = segments[segments.length - 1];
  const tag = segments[segments.length - 2];
  if (last !== "llamactl-agent" || !tag) return null;
  return tag;
}

export interface PruneAgentArtifactsOptions {
  artifactsDir?: string;
  /** Restrict pruning to one platform. Default: all known targets. */
  target?: string;
  /** How many versions to keep per platform (newest by mtime).
   *  Default 3. `0` means keep nothing except the active version. */
  keep?: number;
  /** When false (default), report what would be deleted without
   *  touching disk. When true, actually remove the version dirs. */
  execute?: boolean;
}

export interface PrunedAgentVersion {
  target: string;
  tag: string;
  path: string;
  bytes: number;
  mtimeMs: number;
}

export interface PruneAgentArtifactsResult {
  /** Every version considered in this run (including kept ones). */
  inspected: InstalledAgentVersion[];
  /** Versions flagged for removal. When execute=true these are
   *  already gone from disk; when execute=false they're the
   *  dry-run plan. */
  candidates: PrunedAgentVersion[];
  /** Versions actually removed (equals `candidates` when
   *  execute=true; empty on dry-run). */
  removed: PrunedAgentVersion[];
  executed: boolean;
  keep: number;
}

/**
 * Keep the newest `keep` versions per platform (sorted by mtime
 * desc) and flag the rest. The active version — the one the
 * top-level symlink currently resolves to — is never pruned even if
 * it falls outside the keep window, so a prune run can't leave the
 * artifacts directory without a live binary.
 *
 * Dry-run by default; pass `execute: true` to delete.
 */
export function pruneAgentArtifacts(
  opts: PruneAgentArtifactsOptions = {},
): PruneAgentArtifactsResult {
  const keep = opts.keep ?? 3;
  if (!Number.isInteger(keep) || keep < 0) {
    throw new Error(
      `pruneAgentArtifacts: keep must be a non-negative integer (got ${String(keep)})`,
    );
  }
  const inspected = listAgentVersions({
    ...(opts.artifactsDir !== undefined ? { artifactsDir: opts.artifactsDir } : {}),
    ...(opts.target !== undefined ? { target: opts.target } : {}),
  });
  const candidates = collectPruneCandidates(groupVersionsByTarget(inspected), keep);
  const executed = opts.execute === true;
  const removed = executed ? removePrunedVersions(candidates) : [];
  return { inspected, candidates, removed, executed, keep };
}

function groupVersionsByTarget(
  inspected: InstalledAgentVersion[],
): Map<string, InstalledAgentVersion[]> {
  const byTarget = new Map<string, InstalledAgentVersion[]>();
  for (const v of inspected) {
    const bucket = byTarget.get(v.target) ?? [];
    bucket.push(v);
    byTarget.set(v.target, bucket);
  }
  return byTarget;
}

/** Sort each platform's versions desc by mtime, keep the first
 *  `keep`, and flag the rest — except the active version, which is
 *  never pruned. */
function collectPruneCandidates(
  byTarget: Map<string, InstalledAgentVersion[]>,
  keep: number,
): PrunedAgentVersion[] {
  const candidates: PrunedAgentVersion[] = [];
  for (const bucket of byTarget.values()) {
    bucket.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = keep; i < bucket.length; i++) {
      const v = bucket[i];
      if (!v) continue;
      if (v.active) continue;
      candidates.push({
        target: v.target,
        tag: v.tag,
        path: v.path,
        bytes: v.bytes,
        mtimeMs: v.mtimeMs,
      });
    }
  }
  return candidates;
}

function removePrunedVersions(candidates: PrunedAgentVersion[]): PrunedAgentVersion[] {
  const removed: PrunedAgentVersion[] = [];
  for (const c of candidates) {
    const versionDir = dirname(c.path);
    try {
      rmSync(versionDir, { recursive: true, force: true });
      removed.push(c);
    } catch {
      // swallow — the CLI can surface undeleted entries by
      // diffing candidates vs removed.
    }
  }
  return removed;
}
