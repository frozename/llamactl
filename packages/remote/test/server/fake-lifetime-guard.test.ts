// #335 regression: fake engine fixtures must not outlive the test runner that
// owns them. The survival suites launch fakes detached, in their own session,
// and used to reap them only in afterAll; a runner killed from outside (a
// timeout wrapper, a mutation gate, SIGKILL under load) orphaned every fake
// forever. Each fake now watches an owner pid baked into its launch script
// and exits once that owner is gone, or after a bounded lifetime.
//
// The owner here is a short-lived `sleep` standing in for the bun test
// runner, so killing it simulates the runner dying without killing this test.
// The fake still has to survive the death of the process that launched it:
// only the owner's death may stop it.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { guardJs, guardSh, ownerExports } from "../../../core/test/fake-lifetime-guard.js";
import { reapFakeProcesses } from "../../../core/test/fake-process-reaper.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import {
  ephemeralPort,
  FAKE_ENGINE,
  makeFixtureDirs,
  waitFor,
} from "../fixtures/engine-survival-helpers.js";
import { writeFakeSystemdRun } from "../fixtures/fake-systemd-run.js";

const EXIT_BOUND_MS = 3000;
const spawnedPids = new Set<number>();
const owners: ChildProcess[] = [];
let scratchRoot = "";

beforeAll(() => {
  scratchRoot = mkdtempSync(join(tmpdir(), "llamactl-fake-lifetime-guard-"));
});

afterAll(async () => {
  for (const owner of owners) {
    owner.kill("SIGKILL");
  }
  await reapFakeProcesses({ scratch: scratchRoot, pids: [...spawnedPids] });
  rmSync(scratchRoot, { recursive: true, force: true });
});

interface Owner {
  readonly proc: ChildProcess;
  readonly pid: number;
}

function startOwner(): Owner {
  const proc = nodeSpawn("/bin/sleep", ["60"], { stdio: "ignore" });
  owners.push(proc);
  if (proc.pid === undefined) throw new Error("owner did not start");
  return { proc, pid: proc.pid };
}

// Kill the stand-in owner and wait until it is reaped, so `kill -0` on its pid
// answers ESRCH the way it does for a dead runner (a zombie still answers 0).
async function killOwner(owner: Owner): Promise<void> {
  const exited = new Promise<void>((resolve) => {
    owner.proc.once("exit", () => {
      resolve();
    });
  });
  owner.proc.kill("SIGKILL");
  await exited;
}

function startDetached(command: string, args: readonly string[], argv0?: string): ChildProcess {
  const child = nodeSpawn(command, [...args], {
    stdio: "ignore",
    detached: true,
    ...(argv0 === undefined ? {} : { argv0 }),
  });
  if (child.pid === undefined) throw new Error(`${command} did not start`);
  spawnedPids.add(child.pid);
  return child;
}

function waitExit(child: ChildProcess, budgetMs: number): Promise<"exited" | "timeout"> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve("exited");
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve("timeout");
    }, budgetMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve("exited");
    });
  });
}

function writeEngineWrapper(dir: string, ownerPid: number, maxMs: number): string {
  const path = join(dir, "llama-server");
  writeFileSync(
    path,
    `#!/bin/bash\n${ownerExports(ownerPid, maxMs)}exec -a llama-server "${process.execPath}" "${FAKE_ENGINE}" "$@"\n`,
    { mode: 0o755 },
  );
  return path;
}

async function serving(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${String(port)}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

test("makeFixtureDirs bakes this runner in as the fake engine's owner", () => {
  const dirs = makeFixtureDirs(scratchRoot);
  const wrapper = readFileSync(join(dirs.binDir, "llama-server"), "utf8");
  expect(wrapper).toContain(`export FAKE_ENGINE_OWNER_PID=${String(process.pid)}\n`);
  expect(wrapper).toContain("export FAKE_ENGINE_MAX_LIFETIME_MS=");
  expect(wrapper).toContain(`exec -a llama-server "${process.execPath}" "${FAKE_ENGINE}" "$@"`);
});

test("fake-survival-engine exits once its owner is gone, not when its launcher dies", async () => {
  const dir = mkdtempSync(join(scratchRoot, "owner-"));
  const owner = startOwner();
  const wrapper = writeEngineWrapper(dir, owner.pid, 10 * 60_000);
  const port = ephemeralPort();
  // Launch through a bash parent that backgrounds the engine and exits at
  // once: the engine must outlive that launcher while its owner lives.
  const launcher = startDetached("/bin/bash", [
    "-c",
    `"${wrapper}" --host 127.0.0.1 --port ${String(port)} -m "${dir}/m.gguf" </dev/null >/dev/null 2>&1 & echo $! > "${dir}/pid"`,
  ]);
  expect(await waitExit(launcher, 5000)).toBe("exited");
  await waitFor(() => serving(port), "fake engine serving", 10_000);
  const enginePid = Number(readFileSync(join(dir, "pid"), "utf8").trim());
  spawnedPids.add(enginePid);

  // Launcher gone, owner alive: still serving after several watchdog polls.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(await serving(port)).toBe(true);

  await killOwner(owner);
  const started = Date.now();
  await waitFor(async () => !(await serving(port)), "fake engine exit", EXIT_BOUND_MS);
  await waitFor(
    () => {
      try {
        process.kill(enginePid, 0);
        return false;
      } catch {
        return true;
      }
    },
    "fake engine pid gone",
    EXIT_BOUND_MS,
  );
  expect(Date.now() - started).toBeLessThan(EXIT_BOUND_MS);
});

test("fake-survival-engine exits by itself after its lifetime bound", async () => {
  const dir = mkdtempSync(join(scratchRoot, "bound-"));
  const owner = startOwner();
  const wrapper = writeEngineWrapper(dir, owner.pid, 1500);
  const port = ephemeralPort();
  const engine = startDetached(wrapper, ["--host", "127.0.0.1", "--port", String(port)]);
  await waitFor(() => serving(port), "fake engine serving", 10_000);
  expect(await waitExit(engine, 1500 + EXIT_BOUND_MS)).toBe("exited");
});

test("guardSh loops end once the owner is gone", async () => {
  const owner = startOwner();
  const loop = startDetached("/bin/bash", ["-c", `${guardSh(owner.pid)} sleep 0.05; done`]);
  expect(await waitExit(loop, 500)).toBe("timeout");
  await killOwner(owner);
  expect(await waitExit(loop, EXIT_BOUND_MS)).toBe("exited");
});

test("guardSh loops end after their lifetime bound", async () => {
  const owner = startOwner();
  const loop = startDetached("/bin/bash", ["-c", `${guardSh(owner.pid, 1)} sleep 0.05; done`]);
  expect(await waitExit(loop, 1000 + EXIT_BOUND_MS)).toBe("exited");
});

test("the hanging fake systemd-run exits once its owner is gone", async () => {
  const dir = mkdtempSync(join(scratchRoot, "sdrun-"));
  const owner = startOwner();
  const path = writeFakeSystemdRun(dir, "hang", owner.pid);
  const wrapper = startDetached(path, ["--user", "--scope", "--unit=llama-guard-test"]);
  expect(await waitExit(wrapper, 500)).toBe("timeout");
  await killOwner(owner);
  expect(await waitExit(wrapper, EXIT_BOUND_MS)).toBe("exited");
});

test("guardJs fakes exit once the owner is gone", async () => {
  const owner = startOwner();
  const fake = startDetached(process.execPath, [
    "-e",
    `${guardJs(owner.pid)}await new Promise(()=>{});`,
  ]);
  expect(await waitExit(fake, 1000)).toBe("timeout");
  await killOwner(owner);
  expect(await waitExit(fake, EXIT_BOUND_MS)).toBe("exited");
});

test("guardJs fakes exit after their lifetime bound", async () => {
  const fake = startDetached(process.execPath, [
    "-e",
    `${guardJs(process.pid, 1000)}await new Promise(()=>{});`,
  ]);
  expect(await waitExit(fake, 1000 + EXIT_BOUND_MS)).toBe("exited");
});
