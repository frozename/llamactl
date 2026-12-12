// Part of #557

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";

import type {
  EngineAdapter,
  EngineBootEnv,
  ModelHostSpecForEngine,
} from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

const adapter = (ENGINES as Record<string, EngineAdapter | undefined>)["libosmos"];

const dir = mkdtempSync(join(tmpdir(), "libosmos-slot-dir-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const binary = join(dir, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const modelsDir = join(dir, "models");
const runtimeDir = join(dir, "runtime");
const workloadName = "libosmos-ds41-ud-iq1s";

const spec: ModelHostSpecForEngine = {
  engine: "libosmos",
  binary,
  endpoint: { host: "127.0.0.1", port: 8084 },
  hostedModels: [{ rel: "DS/UD-IQ1_S/DS-UD-IQ1_S-00001-of-00005.gguf" }],
  extraArgs: ["--max-context", "65536"],
  timeoutSeconds: 60,
};

const bootEnv = (name: string): EngineBootEnv => ({
  LLAMACTL_MODELS_DIR: modelsDir,
  LLAMACTL_RUNTIME_DIR: runtimeDir,
  workloadName: name,
});

const slotDirFor = (name: string): string => join(runtimeDir, "workloads", name, ".osmos", "slots");

describe("libosmos slot dir", () => {
  test("S1: buildBootCommand points OSMOS_SLOT_DIR at the workload runtime slots dir", () => {
    const boot = adapter!.buildBootCommand(spec, bootEnv(workloadName));

    expect(boot.envOverrides?.["OSMOS_SLOT_DIR"]).toBe(slotDirFor(workloadName));
  });

  test("S2: buildBootCommand sets exactly one OSMOS_* environment override", () => {
    const boot = adapter!.buildBootCommand(spec, bootEnv(workloadName));

    expect(boot.envOverrides).toEqual({ OSMOS_SLOT_DIR: slotDirFor(workloadName) });
  });

  test("S3: the slot dir shares .osmos with the config and stays out of the models dir", () => {
    const boot = adapter!.buildBootCommand(spec, bootEnv(workloadName));
    const slotDir = boot.envOverrides?.["OSMOS_SLOT_DIR"] ?? "";
    const configPath = boot.args[boot.args.indexOf("--config") + 1]!;

    expect(dirname(slotDir)).toBe(dirname(configPath));
    expect(slotDir.startsWith(modelsDir + sep)).toBe(false);
    expect(slotDir).not.toBe(join(modelsDir, "DS/UD-IQ1_S", "slots"));
  });

  test("S4: two workload names hosting the same rel get distinct slot dirs", () => {
    const bootA = adapter!.buildBootCommand(spec, bootEnv("arm-a"));
    const bootB = adapter!.buildBootCommand(spec, bootEnv("arm-b"));
    const armA = bootA.envOverrides?.["OSMOS_SLOT_DIR"];
    const armB = bootB.envOverrides?.["OSMOS_SLOT_DIR"];

    expect(armA).not.toBe(armB);
    expect(armA).toBe(slotDirFor("arm-a"));
    expect(armB).toBe(slotDirFor("arm-b"));
  });

  test("S5: a host without a workload name uses the runtime root slots dir", () => {
    const env: EngineBootEnv = {
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMACTL_RUNTIME_DIR: runtimeDir,
    };
    const boot = adapter!.buildBootCommand(spec, env);

    expect(boot.envOverrides?.["OSMOS_SLOT_DIR"]).toBe(join(runtimeDir, ".osmos", "slots"));
  });

  test("S6: buildBootCommand still emits only --config plus the endpoint flags", () => {
    const boot = adapter!.buildBootCommand(spec, bootEnv(workloadName));

    expect(boot.args).toEqual([
      "--config",
      join(runtimeDir, "workloads", workloadName, ".osmos", "osmos.json"),
      "--host",
      "127.0.0.1",
      "--port",
      "8084",
    ]);
  });
});
