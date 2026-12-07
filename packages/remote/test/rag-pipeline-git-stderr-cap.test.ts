import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FetcherContext, RawDoc } from "../src/rag/pipeline/types.js";

import { gitFetcher } from "../src/rag/pipeline/fetchers/git.js";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

// Mirrors the source constant this regression pins.
const CAP = 64 * 1024;
const ERROR_PREFIX = "git clone failed: ";

let tmp = "";
let bigSsh = "";
let smallSsh = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-rag-git-stderr-cap-"));
  bigSsh = join(tmp, "fake-ssh-big");
  smallSsh = join(tmp, "fake-ssh-small");
  writeFileSync(
    bigSsh,
    "#!/bin/sh\nprintf 'FAKESSH:' >&2\nyes x | head -c 2097152 | tr -d '\\n' >&2\nexit 1\n",
  );
  writeFileSync(smallSsh, "#!/bin/sh\necho 'FAKESSH: tiny diagnostic' >&2\nexit 1\n");
  chmodSync(bigSsh, 0o755);
  chmodSync(smallSsh, 0o755);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function makeCtx(scriptPath: string, events: { level: string; msg: string }[]): FetcherContext {
  return {
    spec: {
      kind: "git",
      repo: "ssh://git@127.0.0.1:1/acme/docs.git",
      glob: "**/*.md",
    },
    env: {
      ...process.env,
      GIT_SSH_COMMAND: scriptPath,
      GIT_SSH_VARIANT: "ssh",
      GIT_TERMINAL_PROMPT: "0",
    },
    signal: new AbortController().signal,
    log: (event) => events.push({ level: event.level, msg: event.msg }),
  };
}

async function collect(ctx: FetcherContext): Promise<RawDoc[]> {
  const docs: RawDoc[] = [];
  for await (const doc of gitFetcher.fetch(ctx)) docs.push(doc);
  return docs;
}

describe("gitFetcher stderr cap", () => {
  test("retains at most 64 KiB of a failing clone's stderr", async () => {
    const events: { level: string; msg: string }[] = [];
    const docs = await collect(makeCtx(bigSsh, events));

    expect(docs).toEqual([]);
    const errorEvents = events.filter((event) => event.level === "error");
    expect(errorEvents).toHaveLength(1);
    const msg = errorEvents[0]?.msg ?? "";
    expect(msg.startsWith(`${ERROR_PREFIX}FAKESSH:`)).toBe(true);
    expect(msg).toContain("x".repeat(1024));
    expect(msg.length).toBeLessThanOrEqual(ERROR_PREFIX.length + CAP);
  });

  test("keeps a small clone diagnostic whole", async () => {
    const events: { level: string; msg: string }[] = [];
    const docs = await collect(makeCtx(smallSsh, events));

    expect(docs).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.level === "error" &&
          event.msg.startsWith(ERROR_PREFIX) &&
          event.msg.includes("FAKESSH: tiny diagnostic"),
      ),
    ).toBe(true);
  });
});
