// Part of #557

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { EngineBootEnv, ModelHostSpecForEngine } from "../../src/engines/types.js";

import { libosmosEngine } from "../../src/engines/libosmos.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const tmp = mkdtempSync(join(tmpdir(), "llamactl-libosmos-osmos-preflight-"));

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const STUB = "#!/bin/sh\nexit 0\n";
const binary = join(tmp, "osmos-api");
writeFileSync(binary, STUB, { mode: 0o755 });
chmodSync(binary, 0o755);
const serve = join(tmp, "osmos-serve");
writeFileSync(serve, STUB, { mode: 0o755 });
chmodSync(serve, 0o755);

const modelsDir = join(tmp, "models");
const REL = "DS/UD-IQ1_M/DS-UD-IQ1_M-00001-of-00005.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");

const spec: ModelHostSpecForEngine = {
  engine: "libosmos",
  binary,
  endpoint: { host: "127.0.0.1", port: 8086 },
  hostedModels: [{ rel: REL }],
  extraArgs: ["--max-context", "65536"],
  timeoutSeconds: 60,
};

interface RuntimeFixture {
  runtimeDir: string;
  workloadName: string;
  workloadDir: string;
  osmosDir: string;
  env: EngineBootEnv;
}

function runtimeFixture(caseName: string): RuntimeFixture {
  const runtimeDir = mkdtempSync(join(tmp, `rt-${caseName}-`));
  const workloadName = `pf-${caseName}`;
  const workloadDir = join(runtimeDir, "workloads", workloadName);
  const osmosDir = join(workloadDir, ".osmos");
  return {
    runtimeDir,
    workloadName,
    workloadDir,
    osmosDir,
    env: {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
      workloadName,
    },
  };
}

function run(
  s: ModelHostSpecForEngine,
  env: EngineBootEnv,
): { ok: true } | { ok: false; error: string } | undefined {
  expect(typeof libosmosEngine.preflightLaunch).toBe("function");
  return libosmosEngine.preflightLaunch?.(s, env);
}

async function prepareMessage(s: ModelHostSpecForEngine, env: EngineBootEnv): Promise<string> {
  try {
    await libosmosEngine.prepareLaunch!(s, env);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("prepareLaunch accepted a launch that should have been refused");
}

function refusal(osmosDir: string): { ok: false; error: string } {
  return {
    ok: false,
    error: `libosmos refuses a symlinked or non-directory runtime dir: ${osmosDir}`,
  };
}

function mkdirWorkloadDir(fixture: RuntimeFixture): void {
  mkdirSync(fixture.workloadDir, { recursive: true });
}

function victimDir(caseName: string): string {
  const victim = join(tmp, `victim-${caseName}`);
  mkdirSync(victim, { mode: 0o755 });
  chmodSync(victim, 0o755);
  return victim;
}

describe("#557 libosmos .osmos launch preflight", () => {
  test("O1: refuses a symlinked .osmos dir without touching its victim", () => {
    const fixture = runtimeFixture("o1");
    mkdirWorkloadDir(fixture);
    const victim = victimDir("o1");
    symlinkSync(victim, fixture.osmosDir);

    expect(run(spec, fixture.env)).toEqual(refusal(fixture.osmosDir));
    expect(statSync(victim).mode & 0o777).toBe(0o755);
    expect(readdirSync(victim)).toEqual([]);
  });

  test("O2: refuses a dangling symlinked .osmos dir without creating its target", () => {
    const fixture = runtimeFixture("o2");
    mkdirWorkloadDir(fixture);
    const missingTarget = join(tmp, "nowhere-o2");
    symlinkSync(missingTarget, fixture.osmosDir);

    expect(run(spec, fixture.env)).toEqual(refusal(fixture.osmosDir));
    expect(existsSync(missingTarget)).toBe(false);
  });

  test("O3: refuses a regular-file .osmos path without changing the file", () => {
    const fixture = runtimeFixture("o3");
    mkdirWorkloadDir(fixture);
    writeFileSync(fixture.osmosDir, "keep");

    expect(run(spec, fixture.env)).toEqual(refusal(fixture.osmosDir));
    expect(readFileSync(fixture.osmosDir, "utf8")).toBe("keep");
  });

  test("O4: reports the same ENOTDIR as prepareLaunch", async () => {
    const fixture = runtimeFixture("o4");
    mkdirSync(dirname(fixture.workloadDir), { recursive: true });
    writeFileSync(fixture.workloadDir, "not a directory");

    const msg = await prepareMessage(spec, fixture.env);
    expect(msg).toContain("ENOTDIR");
    expect(run(spec, fixture.env)).toEqual({ ok: false, error: msg });
  });

  test("O5: checks .osmos before launch assets in the same order as prepareLaunch", async () => {
    const fixture = runtimeFixture("o5");
    mkdirWorkloadDir(fixture);
    const victim = victimDir("o5");
    symlinkSync(victim, fixture.osmosDir);
    const assetSpec: ModelHostSpecForEngine = {
      ...spec,
      extraArgs: ["--max-context", "65536", "--picks", "absent.picks"],
    };

    const msg = await prepareMessage(assetSpec, fixture.env);
    expect(msg).toBe(
      `libosmos refuses a symlinked or non-directory runtime dir: ${fixture.osmosDir}`,
    );
    expect(run(assetSpec, fixture.env)).toEqual({ ok: false, error: msg });
  });

  test("G1: accepts an absent workload dir and creates nothing", () => {
    const fixture = runtimeFixture("g1");

    expect(run(spec, fixture.env)).toEqual({ ok: true });
    expect(existsSync(join(fixture.runtimeDir, "workloads"))).toBe(false);
  });

  test("G1b: without LLAMACTL_RUNTIME_DIR, does not create the workload runtime dir", () => {
    const fallbackRoot = mkdtempSync(join(tmp, "rt-g1b-"));
    const workloadName = "pf-g1b";
    const workloadsRoot = join(fallbackRoot, "workloads");
    const env: EngineBootEnv = { LLAMACTL_MODELS_DIR: modelsDir, workloadName };
    const prior = process.env["LOCAL_AI_RUNTIME_DIR"];
    process.env["LOCAL_AI_RUNTIME_DIR"] = fallbackRoot;
    try {
      expect(run(spec, env)).toEqual({ ok: true });
      expect(existsSync(join(workloadsRoot, workloadName))).toBe(false);
      expect(existsSync(workloadsRoot)).toBe(false);
    } finally {
      if (prior === undefined) delete process.env["LOCAL_AI_RUNTIME_DIR"];
      else process.env["LOCAL_AI_RUNTIME_DIR"] = prior;
    }
  });

  test("G2: accepts a real .osmos dir without changing its mode", () => {
    const fixture = runtimeFixture("g2");
    mkdirWorkloadDir(fixture);
    mkdirSync(fixture.osmosDir, { mode: 0o755 });
    chmodSync(fixture.osmosDir, 0o755);

    expect(run(spec, fixture.env)).toEqual({ ok: true });
    expect(statSync(fixture.osmosDir).mode & 0o777).toBe(0o755);
  });

  test("G3: reports a missing model before inspecting .osmos", () => {
    const fixture = runtimeFixture("g3");
    mkdirWorkloadDir(fixture);
    const victim = victimDir("g3");
    symlinkSync(victim, fixture.osmosDir);
    const missingModelSpec: ModelHostSpecForEngine = {
      ...spec,
      hostedModels: [{ rel: "absent/absent.gguf" }],
    };

    expect(run(missingModelSpec, fixture.env)).toEqual({
      ok: false,
      error: "libosmos requires an existing model file: absent/absent.gguf",
    });
  });
});
