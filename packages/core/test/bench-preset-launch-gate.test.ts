// Part of #517 — RED tests pinning the per-profile launch gate inside
// `benchPreset`. At the pinned base the sweep loops straight from argv
// assembly into `runCli` for all three profiles, so a group that becomes
// occupied after the first spawn is never noticed. Post-fix the optional
// `launchRefusal` closure receives the resolved rel once immediately before
// every spawn; a string aborts the sweep as `{ error: <refusal> }` without
// writing a tuned row. Everything is hermetic: temp dirs and an injected
// runCli, no real processes. At base P1-P3 fail BY ASSERTION because the
// unknown option is ignored and the gate spy is never consulted.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { benchPreset, type RunCli } from "../src/bench/runner.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "../src/safe-fs.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const rel = "Demo/demo.gguf";
const REFUSAL =
  "residency lifecycle refused Demo/demo.gguf downloaded -> loading: ExclusiveGroupOccupied: exclusive group g is held by peer in state ready";

type PresetOptions = Parameters<typeof benchPreset>[0] & {
  launchRefusal?: (rel: string) => string | null;
};

describe("bench.benchPreset launch gate", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let originalEnv: NodeJS.ProcessEnv;
  let calls: string[];

  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [k, v] of Object.entries(envForTemp(temp))) {
      if (v !== undefined) process.env[k] = v;
    }
    const modelDir = join(temp.modelsDir, "Demo");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "demo.gguf"), "");
    const binDir = join(temp.devStorage, "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "llama-bench"), "");
    process.env["LLAMA_CPP_BIN"] = binDir;
    mkdirSync(temp.runtimeDir, { recursive: true });
    calls = [];
  });

  afterEach(() => {
    process.env = originalEnv;
    temp.cleanup();
  });

  function runCli(): RunCli {
    return (bin) => {
      calls.push(bin);
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({ n_gen: 64, n_prompt: 0, avg_ts: 25.0 }),
        stderr: "",
      });
    };
  }

  function tunedProfileBody(): string {
    const file = join(temp.runtimeDir, "llama-bench-profiles.tsv");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  // Kills: consulting the gate only once before the sweep, or not at all —
  // the group becomes occupied after the first llama-bench run and the second
  // spawn must never happen.
  test("P1: a group occupied after the first profile aborts before the second spawn", async () => {
    const gateCalls: string[] = [];
    const launchRefusal = (target: string): string | null => {
      gateCalls.push(target);
      return calls.length >= 1 ? REFUSAL : null;
    };
    const opts: PresetOptions = { target: rel, mode: "text", runCli: runCli(), launchRefusal };
    const result = await benchPreset(opts);
    expect(result).toEqual({ error: REFUSAL });
    expect(calls).toHaveLength(1);
    expect(tunedProfileBody()).not.toContain(rel);
  });

  // Kills: a gate checked only after one or more spawns — an already-occupied
  // group must refuse before the first llama-bench process.
  test("P2: an initially occupied group refuses before the first spawn", async () => {
    const launchRefusal = (): string => REFUSAL;
    const opts: PresetOptions = { target: rel, mode: "text", runCli: runCli(), launchRefusal };
    const result = await benchPreset(opts);
    expect(result).toEqual({ error: REFUSAL });
    expect(calls).toEqual([]);
    expect(tunedProfileBody()).not.toContain(rel);
  });

  // Kills: gating the raw target rather than the resolved rel, or checking
  // only once — `current` must reach the gate as Demo/demo.gguf before all
  // three spawns.
  test("P3: a clear gate receives the resolved current rel before every spawn", async () => {
    process.env["LOCAL_AI_SOURCE_MODEL"] = rel;
    const gateCalls: string[] = [];
    const launchRefusal = (target: string): string | null => {
      gateCalls.push(target);
      return null;
    };
    const opts: PresetOptions = {
      target: "current",
      mode: "text",
      runCli: runCli(),
      launchRefusal,
    };
    const result = await benchPreset(opts);
    if ("error" in result) throw new Error(`unexpected error: ${result.error}`);
    expect(result.attempts).toHaveLength(3);
    expect(calls).toHaveLength(3);
    expect(gateCalls).toEqual([rel, rel, rel]);
  });

  test("G1: without a launch gate the three-profile sweep succeeds as before", async () => {
    const result = await benchPreset({ target: rel, mode: "text", runCli: runCli() });
    if ("error" in result) throw new Error(`unexpected error: ${result.error}`);
    expect(result.attempts).toHaveLength(3);
    expect(calls).toHaveLength(3);
    expect(tunedProfileBody()).toContain(rel);
  });
});
