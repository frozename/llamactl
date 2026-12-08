// Part of #367
import type { UnifiedAiRequest, UnifiedStreamEvent } from "@novaproto/contracts";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CliJournalEntry } from "../src/cli/journal.js";

import {
  CLI_STDOUT_MAX_BYTES,
  createCliSubprocessProvider,
  defaultBunSpawnStream,
} from "../src/cli/adapter.js";
import { mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

const CAP = 32 * 1024 * 1024;
const LINE_CAP_TIMEOUT_MS = 30_000;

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

async function collectLineLengths(stdout: AsyncIterable<string>): Promise<number[]> {
  const lengths: number[] = [];
  for await (const line of stdout) lengths.push(line.length);
  return lengths;
}

let tmp = "";
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-cli-stream-line-cap-"));
});
afterEach(() => {
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

const minimalReq: UnifiedAiRequest = {
  model: "fake-model",
  messages: [{ role: "user", content: "hi" }],
};

describe("CLI adapter streaming stdout line cap", () => {
  test(
    "rejects an unterminated stdout line one byte over the cap",
    async () => {
      const r = await defaultBunSpawnStream(
        ["/bin/sh", "-c", `head -c ${String(CAP + 1)} /dev/zero | tr '\\0' x`],
        spawnOpts(),
      );
      let resolved = false;
      let err: unknown;
      try {
        await collectLineLengths(r.stdout);
        resolved = true;
      } catch (caught) {
        err = caught;
      }
      expect(resolved).toBe(false);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/stdout line exceeded/);
      expect((err as Error).message).toContain(String(CAP));
      await r.exitedPromise;
    },
    LINE_CAP_TIMEOUT_MS,
  );

  test(
    "checks the segment before the first newline against the cap",
    async () => {
      const r = await defaultBunSpawnStream(
        [
          "/bin/sh",
          "-c",
          `head -c ${String(CAP)} /dev/zero | tr '\\0' x; sleep 0.3; printf 'x\\n'`,
        ],
        spawnOpts(),
      );
      let resolved = false;
      let err: unknown;
      try {
        await collectLineLengths(r.stdout);
        resolved = true;
      } catch (caught) {
        err = caught;
      }
      // This case exists to pin the first-newline segment check: the
      // pending fragment is exactly CAP bytes, so only counting the
      // segment that terminates at the newline can trip the cap.
      expect(resolved).toBe(false);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/stdout line exceeded/);
      expect((err as Error).message).toContain(String(CAP));
      await r.exitedPromise;
    },
    LINE_CAP_TIMEOUT_MS,
  );

  test(
    "counts stdout line cap bytes rather than UTF-16 units",
    async () => {
      const r = await defaultBunSpawnStream(
        [process.execPath, "-e", "process.stdout.write('é'.repeat(16*1024*1024+1))"],
        spawnOpts(),
      );
      let resolved = false;
      let err: unknown;
      try {
        await collectLineLengths(r.stdout);
        resolved = true;
      } catch (caught) {
        err = caught;
      }
      expect(resolved).toBe(false);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/stdout line exceeded/);
      expect((err as Error).message).toContain(String(CAP));
      await r.exitedPromise;
    },
    LINE_CAP_TIMEOUT_MS,
  );

  test(
    "kills and reaps a child whose over-cap line never terminates",
    async () => {
      const pidfile = join(tmp, "child.pid");
      const opts = {
        ...spawnOpts(),
        env: { ...process.env, PIDFILE: pidfile },
      };
      let pid: number | undefined;
      let iterationTimer: ReturnType<typeof setTimeout> | undefined;
      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const r = await defaultBunSpawnStream(
          [
            "/bin/sh",
            "-c",
            `echo $$ > "$PIDFILE"; head -c ${String(CAP + 4 * 1024 * 1024)} /dev/zero | tr '\\0' x; exec sleep 30`,
          ],
          opts,
        );
        const iteration = collectLineLengths(r.stdout).then(
          () => "resolved" as const,
          () => "rejected" as const,
        );
        const iterationPending = new Promise<"pending">((resolve) => {
          iterationTimer = setTimeout(() => {
            resolve("pending");
          }, 10_000);
        });
        const outcome = await Promise.race([iteration, iterationPending]);
        pid = Number.parseInt(readFileSync(pidfile, "utf8"), 10);
        expect(outcome).toBe("rejected");

        const exitSettled = r.exitedPromise.then(() => "settled" as const);
        const exitPending = new Promise<"pending">((resolve) => {
          exitTimer = setTimeout(() => {
            resolve("pending");
          }, 10_000);
        });
        const exitOutcome = await Promise.race([exitSettled, exitPending]);
        expect(exitOutcome).toBe("settled");

        let killError: NodeJS.ErrnoException | undefined;
        try {
          process.kill(pid, 0);
        } catch (err) {
          killError = err as NodeJS.ErrnoException;
        }
        expect(killError?.code).toBe("ESRCH");
      } finally {
        if (iterationTimer !== undefined) clearTimeout(iterationTimer);
        if (exitTimer !== undefined) clearTimeout(exitTimer);
        if (pid === undefined) {
          try {
            pid = Number.parseInt(readFileSync(pidfile, "utf8"), 10);
          } catch {
            /* the child may not have reached the echo yet */
          }
        }
        if (pid !== undefined && Number.isInteger(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* cleanup is best-effort */
          }
        }
      }
    },
    LINE_CAP_TIMEOUT_MS,
  );

  test(
    "provider surfaces an over-cap stdout line as stream-failed",
    async () => {
      const entries: CliJournalEntry[] = [];
      const provider = createCliSubprocessProvider({
        agentName: "mac-mini",
        binding: {
          name: "claude-pro",
          preset: "claude",
          command: "/bin/sh",
          args: ["-c", `head -c ${String(CAP + 1)} /dev/zero | tr '\\0' x`],
          format: "text",
          timeoutMs: 60_000,
          advertisedModels: [],
          capabilities: ["reasoning"],
        },
        spawnStream: defaultBunSpawnStream,
        journalWrite: (e) => {
          entries.push(e);
          return Promise.resolve();
        },
      });
      const events: UnifiedStreamEvent[] = [];
      for await (const event of provider.streamResponse!(minimalReq)) events.push(event);

      const errors = events.filter(
        (event): event is Extract<UnifiedStreamEvent, { type: "error" }> => event.type === "error",
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]!.error.code).toBe("stream-failed");
      expect(errors[0]!.error.message).toContain("stdout line exceeded");
      expect(events.some((event) => event.type === "done")).toBe(false);
      const oversizedDelta = events.some(
        (event) =>
          event.type === "chunk" &&
          event.chunk.choices.some(
            (choice) =>
              typeof choice.delta.content === "string" && choice.delta.content.length >= CAP,
          ),
      );
      expect(oversizedDelta).toBe(false);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.error_code).toBe("stream-failed");
    },
    LINE_CAP_TIMEOUT_MS,
  );

  test(
    "keeps a line exactly at the cap intact",
    async () => {
      const r = await defaultBunSpawnStream(
        ["/bin/sh", "-c", `head -c ${String(CAP)} /dev/zero | tr '\\0' x; echo`],
        spawnOpts(),
      );
      const lengths = await collectLineLengths(r.stdout);
      expect(lengths).toEqual([CAP]);
      expect((await r.exitedPromise).exitCode).toBe(0);
    },
    LINE_CAP_TIMEOUT_MS,
  );

  test(
    "allows many lines whose combined output exceeds the cap",
    async () => {
      const r = await defaultBunSpawnStream(
        [
          process.execPath,
          "-e",
          "const l='x'.repeat(1048576)+'\\n'; for (let i=0;i<36;i++) process.stdout.write(l)",
        ],
        spawnOpts(),
      );
      const lengths = await collectLineLengths(r.stdout);
      expect(lengths).toHaveLength(36);
      expect(lengths.every((length) => length === 1_048_576)).toBe(true);
      expect(lengths.reduce((sum, length) => sum + length, 0)).toBe(36 * 1024 * 1024);
      expect((await r.exitedPromise).exitCode).toBe(0);
    },
    LINE_CAP_TIMEOUT_MS,
  );

  test(
    "exports a 32 MiB stdout cap",
    () => {
      expect(CLI_STDOUT_MAX_BYTES).toBe(32 * 1024 * 1024);
    },
    LINE_CAP_TIMEOUT_MS,
  );
});
