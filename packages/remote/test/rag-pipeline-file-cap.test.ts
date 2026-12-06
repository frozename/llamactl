// Part of #367
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FetcherContext, RawDoc } from "../src/rag/pipeline/types.js";

import * as fsFetcher from "../src/rag/pipeline/fetchers/filesystem.js";
import { gitFetcher } from "../src/rag/pipeline/fetchers/git.js";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";

const CAP = 8 * 1024 * 1024;

let tmp = "";
let chmoddedFiles: string[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-rag-file-cap-"));
  chmoddedFiles = [];
});

afterEach(() => {
  for (const path of chmoddedFiles) {
    try {
      chmodSync(path, 0o644);
    } catch {
      // The file may already be gone; rmSync below cleans up either way.
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

async function run(cmd: string[], opts: { cwd?: string } = {}): Promise<void> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`${cmd.join(" ")} exited ${String(code)}: ${err}`);
  }
}

function makeCtx(spec: unknown, logs: { level: string; msg: string }[]): FetcherContext {
  return {
    spec,
    log: (e): void => {
      logs.push({ level: e.level, msg: e.msg });
    },
    signal: new AbortController().signal,
    env: process.env,
  };
}

async function collectFilesystem(spec: unknown): Promise<{
  docs: RawDoc[];
  logs: { level: string; msg: string }[];
}> {
  const logs: { level: string; msg: string }[] = [];
  const docs: RawDoc[] = [];
  for await (const doc of fsFetcher.filesystemFetcher.fetch(makeCtx(spec, logs))) {
    docs.push(doc);
  }
  return { docs, logs };
}

describe("RAG source per-file cap", () => {
  test("the exported per-file cap is 8 MiB", () => {
    expect("RAG_FILE_MAX_BYTES" in fsFetcher ? fsFetcher.RAG_FILE_MAX_BYTES : undefined).toBe(CAP);
  });

  test("filesystem source skips a file over the cap with a warning", async () => {
    writeFileSync(join(tmp, "big.md"), Buffer.alloc(CAP + 1, 0x61));
    writeFileSync(join(tmp, "small.md"), "# ok\n");

    const { docs, logs } = await collectFilesystem({
      kind: "filesystem",
      root: tmp,
      glob: "**/*",
    });

    expect(docs.map((doc) => doc.id).sort()).toEqual(["small.md"]);
    expect(
      logs.some(
        (entry) =>
          entry.level === "warn" &&
          entry.msg.includes(`over ${String(CAP)} bytes`) &&
          entry.msg.includes("big.md"),
      ),
    ).toBe(true);
  });

  test("a file of exactly the cap is still ingested", async () => {
    writeFileSync(join(tmp, "exact.md"), Buffer.alloc(CAP, 0x61));

    const { docs } = await collectFilesystem({
      kind: "filesystem",
      root: tmp,
      glob: "**/*",
    });

    expect(docs).toHaveLength(1);
    expect(docs[0]?.id).toBe("exact.md");
    expect(docs[0]?.content.length).toBe(CAP);
  });

  test.skipIf(process.getuid?.() === 0)(
    "the size check runs before the file is opened",
    async () => {
      const bigPath = join(tmp, "big.md");
      writeFileSync(bigPath, Buffer.alloc(CAP + 1, 0x61));
      chmodSync(bigPath, 0o000);
      chmoddedFiles.push(bigPath);

      const { docs, logs } = await collectFilesystem({
        kind: "filesystem",
        root: tmp,
        glob: "**/*",
      });

      expect(docs.some((doc) => doc.id === "big.md")).toBe(false);
      expect(
        logs.some(
          (entry) => entry.level === "warn" && entry.msg.includes(`over ${String(CAP)} bytes`),
        ),
      ).toBe(true);
      expect(logs.some((entry) => entry.msg.includes("unreadable file"))).toBe(false);
    },
  );

  test("a source whose stat size is 0 is still bounded while reading", async () => {
    // /dev/zero stats as size 0 but never ends, so only the running total
    // can stop the read; a cap of 16 must yield null, not 16 or 17 bytes.
    expect(await fsFetcher.readFileUnderCap("/dev/zero", 16)).toBeNull();
  });

  test("a symlink to an endless device is cut off at the cap", async () => {
    // A glob root may hold a symlink to a device; its target stats as size 0,
    // so the stat check passes and the running total must stop the read.
    const link = join(tmp, "endless.md");
    symlinkSync("/dev/zero", link);
    expect(await fsFetcher.readFileUnderCap(link, 16)).toBeNull();
    expect(await fsFetcher.readFileUnderCap(link, 0)).toBeNull();
  });

  test("git source skips a committed file over the cap", async () => {
    const repoDir = join(tmp, "source-repo");
    const bareRepo = join(tmp, "bare.git");
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# r\n");
    writeFileSync(join(repoDir, "docs", "big.md"), Buffer.alloc(CAP + 1, 0x61));

    await run(["git", "init", "-q", "-b", "main", repoDir]);
    await run(["git", "config", "user.email", "test@example.com"], { cwd: repoDir });
    await run(["git", "config", "user.name", "test"], { cwd: repoDir });
    await run(["git", "add", "."], { cwd: repoDir });
    await run(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "initial"], {
      cwd: repoDir,
    });
    await run(["git", "clone", "-q", "--bare", repoDir, bareRepo]);

    const logs: { level: string; msg: string }[] = [];
    const docs: RawDoc[] = [];
    const ctx = makeCtx(
      {
        kind: "git",
        repo: `file://${bareRepo}`,
        glob: "**/*.md",
      },
      logs,
    );
    for await (const doc of gitFetcher.fetch(ctx)) docs.push(doc);

    expect(docs.map((doc) => doc.id).sort()).toEqual(["README.md"]);
    expect(
      logs.some(
        (entry) =>
          entry.level === "warn" &&
          entry.msg.includes(`over ${String(CAP)} bytes`) &&
          entry.msg.includes("big.md"),
      ),
    ).toBe(true);
  });
});
