// Part of #517 — pins the per-profile exclusive-group gate on the agent-side
// `benchPresetRun` subscription. The procedure checks benchLaunchRefusal once
// before the sweep; it must also hand that gate to benchPreset so a group that
// becomes occupied after the first llama-bench profile stops profiles 2 and 3.
// Hermetic: temp dirs, a real seeded residency store, and a llama-bench marker
// script that, on its first run, writes the custom-catalog row that puts the
// rel into the occupied group. The pre-sweep check therefore passes, and only a
// per-profile check can see the group change.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { router } from "../../src/router.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const REL = "Mid-GGUF/mid-Q4_K_M.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const REFUSAL = `residency lifecycle refused ${REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group ${GROUP} is held by peer-qwen in state ready`;

const originalEnv = { ...process.env };
let root = "";
let storePath = "";
let benchMarker = "";

const READY_PATH: ResidencyState[] = ["downloaded", "loading", "warming", "ready"];

function seedReady(model: string): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const to of READY_PATH) {
      const result = store.transitionResidencyState({
        fenceToken: fence.fenceToken,
        model,
        ...(to === "loading" ? { group: GROUP } : {}),
        to,
        expectedVersion: store.getResidencyState(model)?.version ?? 0,
        nowMs: NOW,
      });
      expect(result.ok).toBe(true);
    }
  } finally {
    store.close();
  }
}

async function drain<T>(
  stream: AsyncIterable<T>,
  onEvent?: (event: T) => void,
): Promise<Error | null> {
  try {
    for await (const event of stream) {
      // Progress events carry no assertion weight.
      onEvent?.(event);
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

function markerRuns(): number {
  if (!existsSync(benchMarker)) return 0;
  return readFileSync(benchMarker, "utf8")
    .split("\n")
    .filter((l) => l === "ran").length;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-bench-preset-profile-gate-"));
  const modelsDir = join(root, "models");
  const runtimeDir = join(root, "runtime");
  const binDir = join(root, "bin");
  const catalogFile = join(root, "custom-catalog.tsv");
  storePath = join(root, "residency", "operations.sqlite");
  benchMarker = join(root, "llama-bench.marker");
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const modelPath = join(modelsDir, REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  // Uncatalogued until the first llama-bench run appends its group row.
  writeFileSync(catalogFile, "");
  const row = `mid\tmid\tcustom\tcustom\tcustom\t${REL}\tlocal/mid\tgguf\t{"residencyGroup":"${GROUP}"}`;
  const binPath = join(binDir, "llama-bench");
  writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      `echo ran >> '${benchMarker}'`,
      `printf '%s\\n' '${row}' >> '${catalogFile}'`,
      `echo '{"n_gen":64,"n_prompt":0,"avg_ts":25.0}'`,
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(binPath, 0o755);
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_NODE_NAME: "local",
    LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile,
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
  });
  for (const key of ["LOCAL_AI_SOURCE_MODEL", "LOCAL_AI_BENCH_IMAGE"]) {
    Reflect.deleteProperty(process.env, key);
  }
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

// Mirrors RunCliDiagRecord in packages/core/src/bench/runner.ts (temporary, #517).
interface RunCliDiagRecord {
  pid: number | undefined;
  argv: string[];
  spawnedAtMs: number;
  events: string[];
  resolved: boolean;
}

const RUN_CLI_DIAG_KEY = Symbol.for("llamactl.diag.runCli");

function diagLog(message: string): void {
  console.error(`[diag-r1] ${performance.now().toFixed(1)}ms ${message}`);
}

function diagRecords(): RunCliDiagRecord[] {
  const store = globalThis as unknown as Record<symbol, RunCliDiagRecord[] | undefined>;
  return store[RUN_CLI_DIAG_KEY] ?? [];
}

function diagPs(args: string[]): string {
  try {
    return execFileSync("ps", args, { encoding: "utf8", timeout: 5_000 }).trimEnd();
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string; message?: string };
    return `ps failed (status=${String(e.status)}; a missing pid means the child is gone): ${(e.stdout ?? "").trimEnd()} ${e.message ?? ""}`;
  }
}

/** TEMPORARY (#517) R1 timeline and watchdog; see the R1 test. */
function startR1Diag(): {
  phase: (name: string) => void;
  event: (event: unknown) => void;
  stop: () => void;
} {
  const store = globalThis as unknown as Record<symbol, RunCliDiagRecord[] | undefined>;
  store[RUN_CLI_DIAG_KEY] = [];
  process.env["LLAMACTL_DIAG_RUNCLI"] = "1";
  const startedAt = performance.now();
  let current = "start";
  let events = 0;
  let lastEvent = "none";
  diagLog(`R1 start pid=${String(process.pid)} bun=${Bun.version}`);
  const watchdog = (label: string): void => {
    diagLog(
      `WATCHDOG ${label}: test not settled after ${(performance.now() - startedAt).toFixed(0)}ms`,
    );
    diagLog(`  pending step: ${current}; stream events=${String(events)} last=${lastEvent}`);
    const records = diagRecords();
    if (records.length === 0) diagLog("  no defaultRunCli child spawned yet");
    for (const r of records) {
      diagLog(
        `  child pid=${String(r.pid)} spawnedAt=${r.spawnedAtMs.toFixed(1)}ms resolved=${String(r.resolved)} events=${JSON.stringify(r.events)}`,
      );
      if (r.pid !== undefined) {
        diagLog(
          `  ps -p ${String(r.pid)}:\n${diagPs(["-o", "pid,ppid,stat,etime,command", "-p", String(r.pid)])}`,
        );
      }
    }
    diagLog(
      `  children of test pid ${String(process.pid)}:\n${diagPs([
        "-A",
        "-o",
        "pid,ppid,stat,etime,command",
      ])
        .split("\n")
        .filter((line, i) => i === 0 || line.trim().split(/\s+/)[1] === String(process.pid))
        .join("\n")}`,
    );
    const resources = (
      process as unknown as { getActiveResourcesInfo?: () => string[] }
    ).getActiveResourcesInfo?.();
    diagLog(
      `  active resources: ${resources === undefined ? "unavailable" : JSON.stringify(resources)}`,
    );
  };
  const timers = [
    setTimeout(() => {
      watchdog("5s");
    }, 5_000),
    setTimeout(() => {
      watchdog("15s");
    }, 15_000),
  ];
  return {
    phase: (name: string): void => {
      current = name;
      diagLog(`phase: ${name}`);
    },
    event: (event: unknown): void => {
      events += 1;
      const e = event as { type?: string; profile?: string; code?: number };
      lastEvent = `${e.type ?? "?"}${e.profile === undefined ? "" : ` profile=${e.profile}`}${e.code === undefined ? "" : ` code=${String(e.code)}`}`;
      diagLog(`event #${String(events)}: ${lastEvent}`);
    },
    stop: (): void => {
      for (const timer of timers) clearTimeout(timer);
      diagLog(
        `R1 settled after ${(performance.now() - startedAt).toFixed(1)}ms; last step: ${current}`,
      );
    },
  };
}

describe("#517 benchPresetRun per-profile exclusive-group gate", () => {
  // Kills: benchPresetRun calling benchPreset without launchRefusal — the
  // one-shot pre-sweep check passes, then all three profiles spawn.
  test("R1: a group occupied after the first profile stops profiles 2 and 3", async () => {
    // TEMPORARY (#517): trace the llama-bench child lifecycle so an intermittent
    // macOS CI timeout shows whether the child hung, went zombie, or something
    // else stayed pending. A green run prints only the short timeline.
    const diag = startR1Diag();
    let error: Error | null;
    try {
      seedReady("peer-qwen");
      diag.phase("awaiting router.createCaller().benchPresetRun()");
      const stream = await router.createCaller({}).benchPresetRun({ target: REL, mode: "text" });
      diag.phase("draining benchPresetRun stream");
      error = await drain(stream, diag.event);
      diag.phase(`stream settled error=${JSON.stringify(error?.message ?? null)}`);
    } finally {
      diag.stop();
    }
    expect(error?.message ?? "").toContain(REFUSAL);
    expect(markerRuns()).toBe(1);
    const tuned = join(root, "runtime", "llama-bench-profiles.tsv");
    expect(existsSync(tuned) ? readFileSync(tuned, "utf8") : "").not.toContain(REL);
  }, 20_000);
});
