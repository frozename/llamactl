import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../safe-fs.js";
import {
  activateInfraVersion,
  defaultInfraDir,
  ensurePackageDir,
  infraVersionDir,
} from "./layout.js";

/**
 * Download + verify + extract + activate an infra package. Pure
 * enough to be unit-testable — the network fetch and the tar
 * extraction are both injectable. Production defaults shell out to
 * `curl` / `tar`; tests pass in-memory stubs.
 *
 * Expected tarball shape: a gzipped tar that extracts INTO the
 * version directory (so the tarball root is the version — no
 * leading `llama-cpp-b4500/` wrapper). Packagers who produce `.tar.gz`
 * with a wrapper directory can add `--strip-components=1` via the
 * `extractor` hook when they wire up their own package spec.
 */

export type InfraFetcher = (url: string) => Promise<Uint8Array>;
export type InfraExtractor = (tarballPath: string, destDir: string) => Promise<void>;

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

/** Upper bound on retained stderr per infra spawn. Same bound as
 *  CLI_STDERR_MAX_BYTES: every consumer only folds the head into an
 *  error string, so a chatty tar/cp must not pin megabytes in the
 *  agent's resident set. Part of #367. */
export const INFRA_STDERR_MAX_BYTES = 64 * 1024;

async function defaultFetcher(
  url: string,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Uint8Array> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`infra fetch: ${url} timed out after ${String(timeoutMs)}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
  if (!res.ok) {
    // #367: release the unread error body instead of leaving the transfer running.
    // Fire-and-forget: the fetch timeout is already cleared, so awaiting a cancel()
    // that never settles would hang the install, and a rejecting cancel() must not
    // replace the status error below.
    void res.body?.cancel().catch(() => undefined);
    throw new Error(`infra fetch: ${url} returned ${String(res.status)}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function defaultExtractor(tarballPath: string, destDir: string): Promise<void> {
  // Dynamic import: router.ts loads this module eagerly, while
  // providers/factory.ts deliberately lazy-loads cli/adapter.js so
  // control-only agents never pull it in. A static import here would
  // defeat that split. Part of #367.
  const { readStderrHead } = await import("../cli/adapter.js");
  // `tar` is universal on macOS + Linux. We prefer it over a pure-JS
  // implementation because it handles sparse files, xattrs, and
  // large tarballs efficiently. If the target host is missing tar,
  // the error from Bun.spawn surfaces cleanly to the caller.
  // stdout is never read; `env` is passed explicitly because Bun only
  // honours a PATH set at call time when env is given. Part of #367.
  const proc = Bun.spawn({
    cmd: ["tar", "-xzf", tarballPath, "-C", destDir],
    stdout: "ignore",
    stderr: "pipe",
    env: process.env,
  });
  // Drain stderr BEFORE awaiting exit so a chatty tar can't block on
  // a full pipe; keep only the head. Part of #367.
  const stderrPromise = readStderrHead(proc.stderr, INFRA_STDERR_MAX_BYTES);
  const [code, err] = await Promise.all([proc.exited, stderrPromise]);
  if (code !== 0) {
    throw new Error(`infra extract: tar exited ${String(code)}: ${err.trim() || "(no stderr)"}`);
  }
}

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export interface InstallInfraOptions {
  pkg: string;
  version: string;
  tarballUrl: string;
  /** Hex-encoded SHA-256. Required — no unsigned pulls. */
  sha256: string;
  /** Skip the install if the version dir already exists. Default: true. */
  skipIfPresent?: boolean;
  /** Flip the `current` symlink at the new version on success. Default: true. */
  activate?: boolean;
  base?: string;
  fetcher?: InfraFetcher;
  extractor?: InfraExtractor;
  /** Timeout for the production tarball fetcher. Default: 30s. */
  fetchTimeoutMs?: number;
}

export type InstallResult =
  | { ok: true; state: "installed" | "already-present"; versionDir: string; activated: boolean }
  | { ok: false; reason: "sha-mismatch" | "fetch-failed" | "extract-failed"; error: string };

export async function installInfraPackage(opts: InstallInfraOptions): Promise<InstallResult> {
  const base = opts.base ?? defaultInfraDir();
  const skipIfPresent = opts.skipIfPresent ?? true;
  const activate = opts.activate ?? true;
  const fetcher =
    opts.fetcher ??
    ((url: string): ReturnType<InfraFetcher> => defaultFetcher(url, opts.fetchTimeoutMs));
  const extractor = opts.extractor ?? defaultExtractor;

  ensurePackageDir(opts.pkg, base);
  const versionDir = infraVersionDir(opts.pkg, opts.version, base);

  if (skipIfPresent && existsSync(versionDir)) {
    if (activate) activateInfraVersion(opts.pkg, opts.version, base);
    return {
      ok: true,
      state: "already-present",
      versionDir,
      activated: activate,
    };
  }

  let bytes: Uint8Array;
  try {
    bytes = await fetcher(opts.tarballUrl);
  } catch (err) {
    return { ok: false, reason: "fetch-failed", error: (err as Error).message };
  }
  const actualSha = sha256(bytes);
  if (actualSha !== opts.sha256.toLowerCase()) {
    return {
      ok: false,
      reason: "sha-mismatch",
      error: `expected sha256 ${opts.sha256}, got ${actualSha}`,
    };
  }

  const workDir = mkdtempSync(join(tmpdir(), "llamactl-infra-"));
  const tarballPath = join(workDir, "pkg.tar.gz");
  writeFileSync(tarballPath, bytes);

  // Extract into a staging dir first, then rename into place. Two
  // purposes: (a) a failed extract doesn't leave half a version dir
  // on disk; (b) the move-into-place is atomic so concurrent
  // listInstalledInfra calls never see a partial version.
  const stagingDir = join(workDir, "staging");
  mkdirSync(stagingDir, { recursive: true });
  try {
    await extractor(tarballPath, stagingDir);
  } catch (err) {
    rmSync(workDir, { recursive: true, force: true });
    return { ok: false, reason: "extract-failed", error: (err as Error).message };
  }

  // Clean any prior install at this version (re-install idempotency).
  if (existsSync(versionDir)) {
    rmSync(versionDir, { recursive: true, force: true });
  }
  mkdirSync(versionDir, { recursive: true });

  // Bun.spawn with cp -R so symlinks and permissions survive. The
  // trailing /. keeps the staging contents flat into versionDir.
  // stdout is never read; `env` is passed explicitly because Bun only
  // honours a PATH set at call time when env is given. Part of #367.
  const { readStderrHead } = await import("../cli/adapter.js");
  const cp = Bun.spawn({
    cmd: ["cp", "-R", `${stagingDir}/.`, versionDir],
    stdout: "ignore",
    stderr: "pipe",
    env: process.env,
  });
  // Drain stderr BEFORE awaiting exit so a chatty cp can't block on
  // a full pipe; keep only the head. Part of #367.
  const stderrPromise = readStderrHead(cp.stderr, INFRA_STDERR_MAX_BYTES);
  const [cpCode, err] = await Promise.all([cp.exited, stderrPromise]);
  rmSync(workDir, { recursive: true, force: true });
  if (cpCode !== 0) {
    return {
      ok: false,
      reason: "extract-failed",
      error: `cp exited ${String(cpCode)}: ${err.trim()}`,
    };
  }

  if (activate) {
    activateInfraVersion(opts.pkg, opts.version, base);
  }
  return { ok: true, state: "installed", versionDir, activated: activate };
}
