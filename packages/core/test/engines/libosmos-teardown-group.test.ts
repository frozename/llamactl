// Part of #557

import { describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { libosmosEngine } from "../../src/engines/libosmos.js";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "../../src/safe-fs.js";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(25);
  }
  return pred();
}

async function spawnHost(
  detached: boolean,
  workerScript: string,
  pidFile: string,
): Promise<{ proc: ChildProcess; worker: number }> {
  const proc = spawn("bash", ["-c", `sh -c '${workerScript}' & echo $! > "${pidFile}"; wait`], {
    stdio: "ignore",
    detached,
  });
  const written = await waitUntil(
    () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "",
    5_000,
  );
  if (!written) throw new Error("worker pid file was not written");
  await sleep(200);
  return { proc, worker: Number(readFileSync(pidFile, "utf8").trim()) };
}

function cleanup(proc: ChildProcess, worker: number, detached: boolean, dir: string): void {
  if (detached && proc.pid !== undefined) {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // Best-effort cleanup; failures are not actionable here.
    }
  }
  if (proc.pid !== undefined) {
    try {
      process.kill(proc.pid, "SIGKILL");
    } catch {
      // Best-effort cleanup; failures are not actionable here.
    }
  }
  try {
    process.kill(worker, "SIGKILL");
  } catch {
    // Best-effort cleanup; failures are not actionable here.
  }
  rmSync(dir, { recursive: true, force: true });
}

describe("libosmos teardown process group", () => {
  test("an osmos-serve worker that takes time to exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-osmos-teardown-"));
    const h = await spawnHost(
      true,
      'trap "sleep 1.5; exit 0" TERM; while :; do sleep 0.05; done',
      join(dir, "w.pid"),
    );
    try {
      await libosmosEngine.teardown(h.proc.pid!);
      expect(isAlive(h.worker)).toBe(false);
    } finally {
      cleanup(h.proc, h.worker, true, dir);
    }
  }, 20_000);

  test("a TERM-ignoring worker is SIGKILLed with its group", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-osmos-teardown-"));
    const h = await spawnHost(
      true,
      'trap "" TERM; while :; do sleep 0.05; done',
      join(dir, "w.pid"),
    );
    try {
      await libosmosEngine.teardown(h.proc.pid!);
      expect(isAlive(h.worker)).toBe(false);
      expect(isAlive(h.proc.pid!)).toBe(false);
    } finally {
      cleanup(h.proc, h.worker, true, dir);
    }
  }, 30_000);

  // Guards
  test("an osmos-api that is not its own group leader", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-osmos-teardown-"));
    const h = await spawnHost(false, "while :; do sleep 0.05; done", join(dir, "w.pid"));
    try {
      const outcome = await Promise.race([
        libosmosEngine.teardown(h.proc.pid!).then(() => "teardown" as const),
        sleep(5_000).then(() => "timer" as const),
      ]);
      expect(outcome).toBe("teardown");
      expect(await waitUntil(() => !isAlive(h.proc.pid!), 4_000)).toBe(true);
      expect(isAlive(h.worker)).toBe(true);
    } finally {
      cleanup(h.proc, h.worker, false, dir);
    }
  }, 20_000);

  test("a refused identity sends no signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-osmos-teardown-"));
    const h = await spawnHost(
      true,
      'trap "sleep 1.5; exit 0" TERM; while :; do sleep 0.05; done',
      join(dir, "w.pid"),
    );
    try {
      const recordPath = join(dir, "engine.pid");
      writeFileSync(recordPath, `${String(h.proc.pid)}\n`);
      const past = Date.now() / 1000 - 3600;
      utimesSync(recordPath, past, past);
      // verifyPidFile consults only the record's mtime, so a process that started
      // more than PID_START_SLACK_MS (30 s) after the record is "reused" and must
      // be left alone.
      const outcome = await Promise.race([
        libosmosEngine.teardown(h.proc.pid!, { recordPath }).then(() => "teardown" as const),
        sleep(2_000).then(() => "timer" as const),
      ]);
      expect(outcome).toBe("teardown");
      expect(isAlive(h.proc.pid!)).toBe(true);
      expect(isAlive(h.worker)).toBe(true);
    } finally {
      cleanup(h.proc, h.worker, true, dir);
    }
  }, 20_000);
});
