// Part of #517 — pins the per-profile exclusive-group gate on the agent-side
// `benchPresetRun` subscription. The procedure checks benchLaunchRefusal once
// before the sweep; it must also hand that gate to benchPreset so a group that
// becomes occupied after the first llama-bench profile stops profiles 2 and 3.
// Hermetic: temp dirs, a real seeded residency store, and a fake llama-bench
// runCli (installed via __setBenchRunCliForTests) that, on its first run,
// writes the custom-catalog row that puts the rel into the occupied group. The
// pre-sweep check therefore passes, and only a per-profile check can see the
// group change. The fake runs in-process: this file exercises the gate, not
// process spawning, which flaked on macOS when Bun lost a child's exit event.
import type { bench } from "@llamactl/core";
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { __setBenchRunCliForTests, router } from "../../src/router.js";
import {
  appendFileSync,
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

async function drain<T>(stream: AsyncIterable<T>): Promise<Error | null> {
  try {
    for await (const _event of stream) {
      // Progress events carry no assertion weight.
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
  // benchPreset resolves llama-bench under LLAMA_CPP_BIN, so the binary must
  // exist. It is never executed: a spawn would exit 97 and leave no marker.
  const binPath = join(binDir, "llama-bench");
  writeFileSync(binPath, "#!/bin/sh\nexit 97\n");
  chmodSync(binPath, 0o755);
  const fakeRunCli: bench.RunCli = (_bin, _args, onEvent) => {
    appendFileSync(benchMarker, "ran\n");
    appendFileSync(catalogFile, `${row}\n`);
    const stdout = `{"n_gen":64,"n_prompt":0,"avg_ts":25.0}\n`;
    onEvent?.({ type: "stdout", line: stdout.trimEnd() });
    onEvent?.({ type: "exit", code: 0 });
    return Promise.resolve({ code: 0, stdout, stderr: "" });
  };
  __setBenchRunCliForTests(fakeRunCli);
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
  __setBenchRunCliForTests(null);
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("#517 benchPresetRun per-profile exclusive-group gate", () => {
  // Kills: benchPresetRun calling benchPreset without launchRefusal — the
  // one-shot pre-sweep check passes, then all three profiles spawn.
  test("R1: a group occupied after the first profile stops profiles 2 and 3", async () => {
    seedReady("peer-qwen");
    const error = await drain(
      await router.createCaller({}).benchPresetRun({ target: REL, mode: "text" }),
    );
    expect(error?.message ?? "").toContain(REFUSAL);
    expect(markerRuns()).toBe(1);
    const tuned = join(root, "runtime", "llama-bench-profiles.tsv");
    expect(existsSync(tuned) ? readFileSync(tuned, "utf8") : "").not.toContain(REL);
  }, 20_000);
});

test("#517 holds the exclusive group until each process exits, even across a second caller", async () => {
  const store = openResidencyOperationStore({ path: storePath });
  const catalogPath = join(root, "custom-catalog.tsv");
  writeFileSync(
    catalogPath,
    `mid\tmid\tcustom\tcustom\tcustom\t${REL}\tlocal/mid\tgguf\t{"residencyGroup":"${GROUP}"}\n`,
  );
  let runs = 0;
  let concurrent: Error | null = null;
  const states: string[][] = [];
  const invoke = async (): Promise<Error | null> =>
    await drain(await router.createCaller({}).benchPresetRun({ target: REL, mode: "text" }));
  __setBenchRunCliForTests(async () => {
    runs++;
    states.push(
      store
        .listResidencyStates()
        .filter((row) => row.group === GROUP)
        .map((row) => row.state),
    );
    if (runs === 1) concurrent = await invoke();
    return { code: 0, stdout: '{"n_gen":64,"n_prompt":0,"avg_ts":25.0}\n', stderr: "" };
  });
  try {
    expect(await invoke()).toBeNull();
    expect(runs).toBe(3);
    expect(String(concurrent)).toContain("ExclusiveGroupOccupied");
    expect(states).toEqual([["loading"], ["loading"], ["loading"]]);
    expect(store.listResidencyStates().map((row) => row.state)).toEqual(["downloaded"]);
    __setBenchRunCliForTests(() => Promise.reject(new Error("spawn failed")));
    expect(String(await invoke())).toContain("spawn failed");
    expect(store.listResidencyStates().map((row) => row.state)).toEqual(["downloaded"]);
  } finally {
    store.close();
  }
});
