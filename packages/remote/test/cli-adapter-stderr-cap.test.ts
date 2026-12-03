import { describe, expect, test } from "bun:test";

import { defaultBunSpawn, defaultBunSpawnStream } from "../src/cli/adapter.js";

/**
 * stderr must be memory-capped without cutting the pipe early: the
 * child still drains to EOF, exits on its own, and stdout remains
 * intact. These tests drive real /bin/sh children through the
 * production Bun.spawn path so the cap is pinned at the transport.
 */

const CAP = 64 * 1024;
const FLOOD_TIMEOUT_MS = 20_000;

function flood(n: number): string {
  return `head -c ${String(n)} /dev/zero | tr '\\0' x 1>&2; printf done; exit 3`;
}

function spawnOpts(): {
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  promptOnStdin: boolean;
  prompt: string;
} {
  return {
    env: process.env,
    signal: new AbortController().signal,
    promptOnStdin: false,
    prompt: "",
  };
}

describe("CLI adapter stderr cap", () => {
  test(
    "defaultBunSpawn caps a multi-megabyte stderr flood at the head while draining to EOF",
    async () => {
      const res = await defaultBunSpawn(["/bin/sh", "-c", flood(4 * 1024 * 1024)], spawnOpts());
      expect(Buffer.byteLength(res.stderr, "utf8")).toBeLessThanOrEqual(CAP);
      expect(res.stderr).toBe("x".repeat(CAP));
      expect(res.stdout).toBe("done");
      expect(res.exitCode).toBe(3);
      expect(res.aborted).toBe(false);
    },
    FLOOD_TIMEOUT_MS,
  );

  test(
    "defaultBunSpawn caps stderr one byte above the exact bound",
    async () => {
      const res = await defaultBunSpawn(["/bin/sh", "-c", flood(CAP + 1)], spawnOpts());
      expect(res.stderr.length).toBe(CAP);
    },
    FLOOD_TIMEOUT_MS,
  );

  test(
    "defaultBunSpawnStream caps a multi-megabyte stderr flood without losing stdout or exit state",
    async () => {
      const r = await defaultBunSpawnStream(["/bin/sh", "-c", flood(4 * 1024 * 1024)], spawnOpts());
      const lines: string[] = [];
      for await (const l of r.stdout) lines.push(l);
      expect(lines).toEqual(["done"]);
      expect(await r.exitedPromise).toEqual({ exitCode: 3, aborted: false });
      const s = await r.stderrPromise;
      expect(s.length).toBe(CAP);
      expect(s).toBe("x".repeat(CAP));
    },
    FLOOD_TIMEOUT_MS,
  );

  test("defaultBunSpawn preserves small stderr exactly", async () => {
    const res = await defaultBunSpawn(
      ["/bin/sh", "-c", "printf 'boom\\n' 1>&2; exit 2"],
      spawnOpts(),
    );
    expect(res.stderr).toBe("boom\n");
    expect(res.exitCode).toBe(2);
  });

  test(
    "defaultBunSpawn keeps stderr exactly at the cap intact",
    async () => {
      const res = await defaultBunSpawn(["/bin/sh", "-c", flood(CAP)], spawnOpts());
      expect(res.stderr).toBe("x".repeat(CAP));
    },
    FLOOD_TIMEOUT_MS,
  );

  test("defaultBunSpawnStream preserves UTF-8 stderr exactly", async () => {
    const r = await defaultBunSpawnStream(["/bin/sh", "-c", "printf 'é' 1>&2"], spawnOpts());
    const lines: string[] = [];
    for await (const l of r.stdout) lines.push(l);
    expect(lines).toEqual([]);
    expect(await r.stderrPromise).toBe("é");
    expect(await r.exitedPromise).toEqual({ exitCode: 0, aborted: false });
  });
});
