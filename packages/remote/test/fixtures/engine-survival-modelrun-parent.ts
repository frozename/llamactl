/**
 * Short-lived parent that launches a ModelRun engine through the real
 * core `startServer` and then parks until killed (#806 phase 1).
 *
 * The ModelRun path (`startServer` -> `launchBackground`) is the llama-server
 * the node runs for a plain model target; it detaches the engine the same way
 * the ModelHost path does. Run with `bun <this file> <config-json>`; the
 * config travels as argv, never the environment. The parent records the
 * launch outcome to `resultPath`, then holds its loop open so the test can
 * kill it and confirm the engine survives and is still advertised.
 */

import { startServer } from "../../../core/src/server.js";
import { atomicWriteFileSync } from "../../src/atomic-write.js";

interface ParentConfig {
  readonly name: string;
  readonly target: string;
  readonly endpoint: { readonly host: string; readonly port: number };
  readonly timeoutSeconds: number;
  readonly env: NodeJS.ProcessEnv;
  readonly resultPath: string;
  readonly ownerPid?: number;
  readonly maxLifetimeMs?: number;
}

const raw = process.argv[2];
if (raw === undefined) {
  process.stderr.write("engine-survival-modelrun-parent: missing config argv\n");
  process.exit(2);
}

const config = JSON.parse(raw) as ParentConfig;
let outcome: { ok: boolean; pid: number | null; error: string | null };
try {
  const started = await startServer({
    key: { name: config.name },
    target: config.target,
    endpoint: config.endpoint,
    timeoutSeconds: config.timeoutSeconds,
    skipTuned: true,
    env: config.env,
  });
  outcome = { ok: started.ok, pid: started.pid, error: started.error ?? null };
} catch (error) {
  outcome = { ok: false, pid: null, error: error instanceof Error ? error.message : String(error) };
}

atomicWriteFileSync(config.resultPath, JSON.stringify(outcome));

// Hold the loop so the parent lives until the test signals it.
// #335: exit once the owning test runner is gone or the lifetime bound
// passes, so a killed runner cannot orphan this parent. The interval itself
// is not unref'd: it is what parks the loop.
const ownerPid = config.ownerPid;
const parkDeadline = Date.now() + (config.maxLifetimeMs ?? 10 * 60_000);
setInterval(() => {
  let ownerAlive = true;
  if (ownerPid !== undefined) {
    try {
      process.kill(ownerPid, 0);
    } catch (error) {
      ownerAlive = (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  if (!ownerAlive || Date.now() > parkDeadline) {
    process.exit(0);
  }
}, 250);
