// Part of #367
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CliJournalEntry } from "../src/cli/journal.js";

import * as adapter from "../src/cli/adapter.js";
import { mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

const CAP = 32 * 1024 * 1024;
const FLOOD_TIMEOUT_MS = 20_000;

const adapterWithStdoutCap = adapter as typeof adapter & {
  CLI_STDOUT_MAX_BYTES?: number;
};

function stdoutFlood(n: number): string {
  return `head -c ${String(n)} /dev/zero | tr '\\0' x`;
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

let tmp = "";
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-cli-stdout-cap-"));
});
afterEach(() => {
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

describe("CLI adapter stdout cap", () => {
  test(
    "the production stdout cap is 32 MiB",
    () => {
      expect(adapterWithStdoutCap.CLI_STDOUT_MAX_BYTES).toBe(32 * 1024 * 1024);
    },
    FLOOD_TIMEOUT_MS,
  );

  test(
    "defaultBunSpawn rejects when stdout exceeds the cap",
    async () => {
      let resolved = false;
      let err: unknown;
      try {
        await adapter.defaultBunSpawn(["/bin/sh", "-c", stdoutFlood(CAP + 1)], spawnOpts());
        resolved = true;
      } catch (caught) {
        err = caught;
      }
      expect(resolved).toBe(false);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/stdout exceeded/);
      expect((err as Error).message).toContain(String(CAP));
    },
    FLOOD_TIMEOUT_MS,
  );

  test(
    "defaultBunSpawn kills and reaps a child that keeps stdout open after flooding",
    async () => {
      const pidfile = join(tmp, "child.pid");
      const opts = {
        ...spawnOpts(),
        env: { ...process.env, PIDFILE: pidfile },
      };
      let pid: number | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const spawnPromise = adapter.defaultBunSpawn(
          [
            "/bin/sh",
            "-c",
            `echo $$ > "$PIDFILE"; head -c ${String(CAP + 4 * 1024 * 1024)} /dev/zero | tr '\\0' x; exec sleep 30`,
          ],
          opts,
        );
        const settled = spawnPromise.then(
          () => "resolved" as const,
          () => "rejected" as const,
        );
        const pending = new Promise<"pending">((resolve) => {
          timer = setTimeout(() => {
            resolve("pending");
          }, 10_000);
        });
        const outcome = await Promise.race([settled, pending]);
        pid = Number.parseInt(readFileSync(pidfile, "utf8"), 10);
        expect(outcome).toBe("rejected");
        let killError: NodeJS.ErrnoException | undefined;
        try {
          process.kill(pid, 0);
        } catch (err) {
          killError = err as NodeJS.ErrnoException;
        }
        expect(killError?.code).toBe("ESRCH");
      } finally {
        if (timer !== undefined) clearTimeout(timer);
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
    FLOOD_TIMEOUT_MS,
  );

  test(
    "createResponse surfaces stdout overflow as spawn-failed and journals the failure",
    async () => {
      const entries: CliJournalEntry[] = [];
      const provider = adapter.createCliSubprocessProvider({
        agentName: "n",
        binding: {
          name: "big",
          preset: "custom",
          command: "/bin/sh",
          args: ["-c", stdoutFlood(CAP + 1)],
          format: "text",
          timeoutMs: 15_000,
          advertisedModels: [],
          capabilities: [],
        },
        journalWrite: (e) => {
          entries.push(e);
          return Promise.resolve();
        },
      });
      let resolved = false;
      let err: unknown;
      try {
        await provider.createResponse({
          model: "m",
          messages: [{ role: "user", content: "hi" }],
        });
        resolved = true;
      } catch (caught) {
        err = caught;
      }
      expect(resolved).toBe(false);
      expect((err as { code?: string }).code).toBe("spawn-failed");
      expect((err as Error).message).toMatch(/stdout exceeded/);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.ok).toBe(false);
      expect(entries[0]!.error_code).toBe("spawn-failed");
    },
    FLOOD_TIMEOUT_MS,
  );

  test(
    "defaultBunSpawn keeps stdout exactly at the cap intact",
    async () => {
      const res = await adapter.defaultBunSpawn(["/bin/sh", "-c", stdoutFlood(CAP)], spawnOpts());
      expect(res.stdout).toBe("x".repeat(CAP));
      expect(res.exitCode).toBe(0);
      expect(res.aborted).toBe(false);
    },
    FLOOD_TIMEOUT_MS,
  );

  test(
    "defaultBunSpawn preserves UTF-8 stdout and non-zero exits below the cap",
    async () => {
      const res = await adapter.defaultBunSpawn(
        ["/bin/sh", "-c", "printf 'héllo'; exit 4"],
        spawnOpts(),
      );
      expect(res.stdout).toBe("héllo");
      expect(res.exitCode).toBe(4);
      expect(res.aborted).toBe(false);
    },
    FLOOD_TIMEOUT_MS,
  );
});
