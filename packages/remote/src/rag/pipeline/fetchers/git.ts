import { resolveSecret } from "@llamactl/core/config/secret";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import type { Fetcher, FetcherContext } from "../types.js";

/**
 * Git source fetcher. Shallow-clones the declared repo into a tmpdir,
 * walks the resulting tree (reusing the filesystem fetcher's scanner
 * + binary heuristic), and removes the checkout when the source
 * completes or aborts. No persistent state — every run is a fresh
 * clone, so the runtime's journal-based dedupe is the only source of
 * "have I seen this before" truth.
 *
 * Shell out to `git` directly via Bun.spawn — no new dependency.
 * Auth uses the same env:/keychain:/file: token-ref grammar as the
 * http source, injected as a `https://x-access-token:<token>@host/
 * path` URL rewrite. That works for GitHub, GitLab, and Gitea; SSH
 * URLs (`git@host:org/repo.git`) bypass the injection because their
 * auth is per-user SSH config, not a token.
 */
import { readStderrHead } from "../../../cli/adapter.js";
import { mkdtempSync, rmSync } from "../../../safe-fs.js";
import { GitSourceSpecSchema } from "../schema.js";
import { looksBinary, RAG_FILE_MAX_BYTES, readFileUnderCap } from "./filesystem.js";

type GitSourceSpec = ReturnType<typeof GitSourceSpecSchema.parse>;

/** Read a file for ingestion. `null` means skip it (binary content
 *  or unreadable) — both cases are logged, not fatal. */
async function readIngestibleFile(absPath: string, ctx: FetcherContext): Promise<string | null> {
  try {
    const buf = await readFileUnderCap(absPath, RAG_FILE_MAX_BYTES);
    if (buf === null) {
      ctx.log({
        level: "warn",
        msg: `skipping file over ${String(RAG_FILE_MAX_BYTES)} bytes: ${absPath}`,
      });
      return null;
    }
    if (looksBinary(buf)) {
      ctx.log({ level: "warn", msg: `skipping binary file: ${absPath}` });
      return null;
    }
    return buf.toString("utf8");
  } catch (err) {
    ctx.log({
      level: "warn",
      msg: `unreadable file: ${absPath}`,
      data: { error: (err as Error).message },
    });
    return null;
  }
}

function gitDocMetadata(spec: GitSourceSpec, path: string): Record<string, unknown> {
  return {
    source_kind: "git",
    repo: spec.repo,
    path,
    ...(spec.ref !== undefined ? { ref: spec.ref } : {}),
    ...(spec.subpath !== undefined ? { subpath: spec.subpath } : {}),
    ...(spec.tag ?? {}),
  };
}

function removeTmpCheckout(tmp: string): void {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // Tmpdir cleanup failure is non-fatal — OS will GC /tmp
    // eventually. We prefer to keep the run successful.
  }
}

/**
 * Build the `git clone` argv. Defense-in-depth against git's own
 * option parser (argv-array spawn stops shell metacharacters but does
 * nothing against `--upload-pack=`/`ext::`-style flag/transport
 * injection):
 *   - the `ref` is passed via the single-arg `--branch=<ref>` form so
 *     it can never be split into a separate token, and
 *   - a literal `--` end-of-options marker sits immediately before the
 *     positional `<cloneUrl> <tmp>` so neither can be consumed as a
 *     flag even if it begins with a dash.
 * The schema (`GitSourceSpecSchema`) rejects leading-dash and
 * dangerous-transport repos/refs at parse time; this is the second
 * layer so a future caller that bypasses the schema still fails safe.
 */
export function buildCloneArgs(
  spec: { ref?: string | undefined },
  cloneUrl: string,
  tmp: string,
): string[] {
  const cloneArgs = ["clone", "--depth=1", "--quiet"];
  if (spec.ref) cloneArgs.push(`--branch=${spec.ref}`);
  cloneArgs.push("--", cloneUrl, tmp);
  return cloneArgs;
}

export const gitFetcher: Fetcher = {
  kind: "git",
  async *fetch(ctx) {
    const spec = GitSourceSpecSchema.parse(ctx.spec);
    const tmp = mkdtempSync(join(tmpdir(), "llamactl-rag-git-"));
    try {
      const cloneUrl = resolveCloneUrl(spec, ctx);
      const cloneArgs = buildCloneArgs(spec, cloneUrl, tmp);
      const cloneResult = await runGit(cloneArgs, { cwd: process.cwd(), env: ctx.env });
      if (!cloneResult.ok) {
        ctx.log({
          level: "error",
          msg: `git clone failed: ${cloneResult.stderr.trim()}`,
          data: { repo: spec.repo, ref: spec.ref },
        });
        return;
      }

      const root = spec.subpath ? resolve(tmp, spec.subpath) : tmp;
      if (spec.subpath) {
        const guard = tmp.endsWith(sep) ? tmp : tmp + sep;
        if (!root.startsWith(guard)) {
          ctx.log({
            level: "error",
            msg: `git source: subpath escapes clone directory`,
            data: { subpath: spec.subpath },
          });
          return;
        }
      }
      for await (const absPath of scanFiles(root, spec.glob)) {
        if (ctx.signal.aborted) return;
        const content = await readIngestibleFile(absPath, ctx);
        if (content === null) continue;
        const rel = relative(root, absPath);
        yield {
          id: rel || absPath,
          content,
          metadata: gitDocMetadata(spec, rel || absPath),
        };
      }
    } finally {
      removeTmpCheckout(tmp);
    }
  },
};

/** Only the first 64 KiB of a git child's stderr is retained; the rest
 *  is drained and dropped so the child never stalls on a full pipe.
 *  Part of #367; same bound as CLI_STDERR_MAX_BYTES. */
export const RAG_GIT_STDERR_MAX_BYTES = 64 * 1024;

export interface GitResult {
  ok: boolean;
  stderr: string;
  code: number;
}

async function runGit(
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<GitResult> {
  // Prefer Bun.spawn; fall back to node:child_process for non-Bun
  // test runs. Most llamactl test runs use Bun, but keep both paths
  // compiling for portability.
  const BunGlobal = (globalThis as { Bun?: { spawn: typeof Bun.spawn } }).Bun;
  if (BunGlobal?.spawn) {
    const proc = BunGlobal.spawn(["git", ...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdout: "ignore",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([
      readStderrHead(proc.stderr as ReadableStream<Uint8Array>, RAG_GIT_STDERR_MAX_BYTES),
      proc.exited,
    ]);
    return { ok: code === 0, stderr, code };
  }
  // Fallback for plain Node.
  return await runGitViaChildProcess(args, opts);
}

/** Byte-capped stderr accumulator. `push` every chunk the child
 *  writes: chunks past the cap are consumed and dropped (so the child
 *  never stalls on a full pipe), and `text()` returns at most
 *  `maxBytes` bytes of the head. */
export function createStderrHeadCollector(maxBytes: number): {
  push: (chunk: Uint8Array) => void;
  text: () => string;
} {
  const chunks: Uint8Array[] = [];
  let retained = 0;
  return {
    push(chunk: Uint8Array): void {
      if (retained >= maxBytes) return;
      const remaining = maxBytes - retained;
      chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      retained += chunk.length;
    },
    text(): string {
      return Buffer.concat(chunks).toString();
    },
  };
}

/** `node:child_process` spawn path of `runGit`, used when `Bun.spawn`
 *  is unavailable. Exported so the Node path is exercised directly by
 *  tests (Bun provides `node:child_process` too). */
export async function runGitViaChildProcess(
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<GitResult> {
  const { spawn } = await import("node:child_process");
  return await new Promise<GitResult>((resolvePromise) => {
    const child = spawn("git", args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const stderr = createStderrHeadCollector(RAG_GIT_STDERR_MAX_BYTES);
    child.stderr.on("data", (b: Buffer) => {
      stderr.push(b);
    });
    child.on("close", (code) => {
      resolvePromise({
        ok: code === 0,
        stderr: stderr.text(),
        code: code ?? 1,
      });
    });
  });
}

/**
 * When `auth.tokenRef` is set and the clone URL is https://, rewrite
 * the URL to embed the token as `x-access-token` basic-auth. SSH URLs
 * and local paths are returned unchanged — their auth is elsewhere.
 */
function resolveCloneUrl(
  spec: { repo: string; auth?: { tokenRef: string } | undefined },
  ctx: FetcherContext,
): string {
  if (!spec.auth?.tokenRef) return spec.repo;
  if (!spec.repo.startsWith("https://")) return spec.repo;
  let token: string;
  try {
    token = resolveSecret(spec.auth.tokenRef, ctx.env);
  } catch (err) {
    ctx.log({
      level: "warn",
      msg: "git source: unable to resolve tokenRef, falling back to unauth clone",
      data: { error: (err as Error).message },
    });
    return spec.repo;
  }
  const url = new URL(spec.repo);
  url.username = "x-access-token";
  url.password = token;
  return url.toString();
}

/**
 * Local scanner — duplicated from filesystem.ts to avoid cross-
 * fetcher imports that would muddy the contract surface. Kept in
 * sync with the filesystem version; if one grows a bug, check the
 * other.
 */
async function* scanFiles(root: string, pattern: string): AsyncIterable<string> {
  const BunGlobal = (
    globalThis as {
      Bun?: {
        Glob: new (p: string) => {
          scan: (opts: { cwd: string; absolute?: boolean }) => AsyncIterable<string>;
        };
      };
    }
  ).Bun;
  if (BunGlobal?.Glob) {
    const g = new BunGlobal.Glob(pattern);
    for await (const entry of g.scan({ cwd: root, absolute: true })) {
      yield entry;
    }
    return;
  }
  const { readdir } = await import("node:fs/promises");
  const regex = globToRegex(pattern);
  async function* walk(dir: string): AsyncIterable<string> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        yield* walk(abs);
      } else if (e.isFile()) {
        const rel = relative(root, abs);
        if (regex.test(rel)) yield abs;
      }
    }
  }
  yield* walk(root);
}

function globToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const { fragment, nextIndex } = translateGlobChar(glob, i);
    re += fragment;
    i = nextIndex;
  }
  // eslint-disable-next-line security/detect-non-literal-regexp -- Pattern is built by this translator from the trusted pipeline-manifest glob; every regex metacharacter is escaped.
  return new RegExp(`^${re}$`);
}

/** Translate one glob character into its regex fragment, returning
 *  the index the scan should resume from (multi-char `**` tokens
 *  consume extra input). */
function translateGlobChar(glob: string, i: number): { fragment: string; nextIndex: number } {
  const c = glob.charAt(i);
  if (c === "*") return translateStar(glob, i);
  if (c === "?") return { fragment: "[^/]", nextIndex: i };
  if ("\\^$+{}()|[].".includes(c)) return { fragment: `\\${c}`, nextIndex: i };
  return { fragment: c, nextIndex: i };
}

/** `**` (with an optional trailing `/`) swallows path separators;
 *  a single `*` stays within one segment. */
function translateStar(glob: string, i: number): { fragment: string; nextIndex: number } {
  if (glob[i + 1] !== "*") {
    return { fragment: "[^/]*", nextIndex: i };
  }
  let next = i + 1;
  if (glob[next + 1] === "/") next++;
  return { fragment: ".*", nextIndex: next };
}
