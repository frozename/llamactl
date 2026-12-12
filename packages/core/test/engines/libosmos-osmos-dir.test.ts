// Part of #557
/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void; prepareLaunch failure assertions must await it per the #557 test contract. */

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type {
  EngineAdapter,
  EngineBootEnv,
  ModelHostSpecForEngine,
} from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const adapter = (ENGINES as Record<string, EngineAdapter | undefined>)["libosmos"];

const dir = mkdtempSync(join(tmpdir(), "libosmos-osmos-dir-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const STUB = "#!/bin/sh\nexit 0\n";
const binary = join(dir, "osmos-api");
writeFileSync(binary, STUB, { mode: 0o755 });
writeFileSync(join(dir, "osmos-serve"), STUB, { mode: 0o755 });

const modelsDir = join(dir, "models");
const REL = "DS/UD-IQ1_M/DS-UD-IQ1_M-00001-of-00005.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");

const spec: ModelHostSpecForEngine = {
  engine: "libosmos",
  binary,
  endpoint: { host: "127.0.0.1", port: 8084 },
  hostedModels: [{ rel: REL }],
  extraArgs: ["--max-context", "65536"],
  timeoutSeconds: 60,
};

const prep = (s: ModelHostSpecForEngine, e: EngineBootEnv): Promise<void> =>
  Promise.resolve().then(() => adapter!.prepareLaunch!(s, e));

const bootEnv = (runtimeDir: string, workloadName: string): EngineBootEnv => ({
  LLAMACTL_MODELS_DIR: modelsDir,
  LLAMACTL_RUNTIME_DIR: runtimeDir,
  workloadName,
});

interface RuntimeFixture {
  runtimeDir: string;
  workloadName: string;
  osmosDir: string;
  env: EngineBootEnv;
}

const runtimeFixture = (caseName: string): RuntimeFixture => {
  const runtimeDir = mkdtempSync(join(dir, `runtime-${caseName}-`));
  const workloadName = `osmos-${caseName}`;
  const workloadDir = join(runtimeDir, "workloads", workloadName);
  mkdirSync(workloadDir, { recursive: true });
  return {
    runtimeDir,
    workloadName,
    osmosDir: join(workloadDir, ".osmos"),
    env: bootEnv(runtimeDir, workloadName),
  };
};

const symlinkedVictimFixture = (caseName: string): { fixture: RuntimeFixture; victim: string } => {
  const fixture = runtimeFixture(caseName);
  const victim = join(dir, `victim-${caseName}`);
  mkdirSync(victim, { mode: 0o755 });
  chmodSync(victim, 0o755);
  symlinkSync(victim, fixture.osmosDir);
  return { fixture, victim };
};

const expectMaxContext = (configPath: string): void => {
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  expect(parsed["max_context"]).toBe(65536);
};

describe("libosmos .osmos runtime dir", () => {
  test("R1: a live symlinked .osmos dir is refused before chmod or writes", async () => {
    const { fixture, victim } = symlinkedVictimFixture("r1");

    await expect(prep(spec, fixture.env)).rejects.toThrow(
      "libosmos refuses a symlinked or non-directory runtime dir",
    );

    expect(statSync(victim).mode & 0o777).toBe(0o755);
    expect(readdirSync(victim)).toEqual([]);
  });

  test("R2: a dangling symlinked .osmos dir is refused without creating its target", async () => {
    const fixture = runtimeFixture("r2");
    const missingTarget = join(dir, "nowhere-r2");
    symlinkSync(missingTarget, fixture.osmosDir);

    await expect(prep(spec, fixture.env)).rejects.toThrow(
      "libosmos refuses a symlinked or non-directory runtime dir",
    );

    expect(existsSync(missingTarget)).toBe(false);
  });

  test("R3: a regular-file .osmos path is refused without changing the file", async () => {
    const fixture = runtimeFixture("r3");
    writeFileSync(fixture.osmosDir, "x");

    await expect(prep(spec, fixture.env)).rejects.toThrow(
      "libosmos refuses a symlinked or non-directory runtime dir",
    );

    expect(lstatSync(fixture.osmosDir).isFile()).toBe(true);
    expect(readFileSync(fixture.osmosDir, "utf8")).toBe("x");
  });

  test("R4: the refusal names the absolute .osmos path", async () => {
    const { fixture } = symlinkedVictimFixture("r4");

    await expect(prep(spec, fixture.env)).rejects.toThrow(
      join(fixture.runtimeDir, "workloads", fixture.workloadName, ".osmos"),
    );
  });

  test("G1: an absent .osmos dir is created privately with a private config", async () => {
    const fixture = runtimeFixture("g1");

    await prep(spec, fixture.env);

    const home = lstatSync(fixture.osmosDir);
    expect(home.isSymbolicLink()).toBe(false);
    expect(home.isDirectory()).toBe(true);
    expect(home.mode & 0o777).toBe(0o700);

    const configPath = join(fixture.osmosDir, "osmos.json");
    const config = lstatSync(configPath);
    expect(config.isSymbolicLink()).toBe(false);
    expect(config.isFile()).toBe(true);
    expect(config.mode & 0o777).toBe(0o600);
    expectMaxContext(configPath);
  });

  test("G2: a pre-existing loose real .osmos dir is tightened and used", async () => {
    const fixture = runtimeFixture("g2");
    mkdirSync(fixture.osmosDir, { mode: 0o755 });
    chmodSync(fixture.osmosDir, 0o755);

    await prep(spec, fixture.env);

    const home = lstatSync(fixture.osmosDir);
    expect(home.isSymbolicLink()).toBe(false);
    expect(home.isDirectory()).toBe(true);
    expect(home.mode & 0o777).toBe(0o700);
    const configPath = join(fixture.osmosDir, "osmos.json");
    expect(existsSync(configPath)).toBe(true);
    expectMaxContext(configPath);
  });

  test("G3: buildBootCommand keeps --config inside the workload .osmos dir", () => {
    const fixture = runtimeFixture("g3");

    const command = adapter!.buildBootCommand(spec, fixture.env);
    const configIndex = command.args.indexOf("--config");

    expect(configIndex).toBeGreaterThanOrEqual(0);
    expect(command.args[configIndex + 1]).toBe(join(fixture.osmosDir, "osmos.json"));
  });
});
