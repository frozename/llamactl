/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void; prepareLaunch failure assertions must await it per the #557 test contract. */
// Pins for #557: replacing osmos.json must not write through symlinks or
// hard links, must not mutate a config already open in another fd, and must
// not leave temporary files behind.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type {
  EngineAdapter,
  EngineBootEnv,
  ModelHostSpecForEngine,
} from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import nodeFs, {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const adapter = (ENGINES as Record<string, EngineAdapter | undefined>)["libosmos"];

const dir = mkdtempSync(join(tmpdir(), "libosmos-osmos-json-write-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const binary = join(dir, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(dir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const modelsDir = join(dir, "models");
const REL = "DS/UD-IQ1_M/DS-UD-IQ1_M-00001-of-00005.gguf";
const PACK = "DS-UD-IQ1_M-00001-of-00005";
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

const runtimeFixture = (
  caseName: string,
): {
  osmosDir: string;
  configPath: string;
  env: EngineBootEnv;
} => {
  const runtimeDir = mkdtempSync(join(dir, `runtime-${caseName}-`));
  const workloadName = `osmos-${caseName}`;
  const osmosDir = join(runtimeDir, "workloads", workloadName, ".osmos");
  mkdirSync(osmosDir, { recursive: true, mode: 0o700 });
  return {
    osmosDir,
    configPath: join(osmosDir, "osmos.json"),
    env: bootEnv(runtimeDir, workloadName),
  };
};

const expectWrittenConfig = (configPath: string): void => {
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  expect(parsed).toEqual({
    pack: PACK,
    model: join(modelsDir, REL),
    max_context: 65536,
  });
};

const expectPrivateRegularFile = (configPath: string): void => {
  const entry = lstatSync(configPath);
  expect(entry.isSymbolicLink()).toBe(false);
  expect(entry.isFile()).toBe(true);
  expect(entry.mode & 0o777).toBe(0o600);
};

describe("libosmos osmos.json replacement", () => {
  test("R1: replacing a symlink does not overwrite or chmod its target", async () => {
    const victimPath = join(dir, "victim.json");
    writeFileSync(victimPath, "keep\n", { mode: 0o644 });
    chmodSync(victimPath, 0o644);
    const fixture = runtimeFixture("r1");
    symlinkSync(victimPath, fixture.configPath);

    await prep(spec, fixture.env);

    expect(readFileSync(victimPath, "utf8")).toBe("keep\n");
    expect(statSync(victimPath).mode & 0o777).toBe(0o644);
    expectPrivateRegularFile(fixture.configPath);
    expectWrittenConfig(fixture.configPath);
  });

  test("R2: replacing a dangling symlink does not create its outside target", async () => {
    const outsideDir = join(dir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const createdPath = join(outsideDir, "created.json");
    const fixture = runtimeFixture("r2");
    symlinkSync(createdPath, fixture.configPath);

    await prep(spec, fixture.env);

    expect(existsSync(createdPath)).toBe(false);
    expectPrivateRegularFile(fixture.configPath);
    expectWrittenConfig(fixture.configPath);
  });

  test("R3: replacing a hard-linked config does not overwrite the other link", async () => {
    const fixture = runtimeFixture("r3");
    writeFileSync(fixture.configPath, "old\n");
    const otherLinkPath = join(dir, "other-link.json");
    nodeFs.linkSync(fixture.configPath, otherLinkPath);

    await prep(spec, fixture.env);

    expect(readFileSync(otherLinkPath, "utf8")).toBe("old\n");
    expectWrittenConfig(fixture.configPath);
  });

  test("R4: a reader holding the old config open keeps reading the old bytes", async () => {
    const fixture = runtimeFixture("r4");
    const oldConfig = '{"max_context":1}';
    writeFileSync(fixture.configPath, oldConfig);
    const fd = openSync(fixture.configPath, "r");

    try {
      await prep(spec, fixture.env);

      const oldLength = Buffer.byteLength(oldConfig);
      const oldBytes = Buffer.alloc(oldLength);
      const bytesRead = readSync(fd, oldBytes, 0, oldLength, 0);
      expect(bytesRead).toBe(oldLength);
      expect(oldBytes.toString("utf8")).toBe(oldConfig);
      expectWrittenConfig(fixture.configPath);
    } finally {
      closeSync(fd);
    }
  });

  test("G1: a fresh write leaves only a private regular osmos.json", async () => {
    const fixture = runtimeFixture("g1");

    await prep(spec, fixture.env);

    expect(readdirSync(fixture.osmosDir)).toEqual(["osmos.json"]);
    expectPrivateRegularFile(fixture.configPath);
    expectWrittenConfig(fixture.configPath);
  });

  test("G2: a loose regular config is replaced with a private new config", async () => {
    const fixture = runtimeFixture("g2");
    writeFileSync(fixture.configPath, "old\n", { mode: 0o644 });
    chmodSync(fixture.configPath, 0o644);

    await prep(spec, fixture.env);

    expectPrivateRegularFile(fixture.configPath);
    expectWrittenConfig(fixture.configPath);
  });

  test("G3: a refused launch leaves the existing config byte-identical", async () => {
    const fixture = runtimeFixture("g3");
    const oldConfig = '{"max_context":1}\n';
    writeFileSync(fixture.configPath, oldConfig);

    await expect(
      prep(
        {
          ...spec,
          extraArgs: ["--max-context", "65536", "--picks", "picks/missing.bin"],
        },
        fixture.env,
      ),
    ).rejects.toThrow("requires an existing --picks path");

    expect(readFileSync(fixture.configPath, "utf8")).toBe(oldConfig);
    expect(readdirSync(fixture.osmosDir)).toEqual(["osmos.json"]);
  });

  test("G4: a failed rename removes the temp file", async () => {
    const fixture = runtimeFixture("g4");
    mkdirSync(fixture.configPath);
    writeFileSync(join(fixture.configPath, "occupant"), "x\n");

    await expect(prep(spec, fixture.env)).rejects.toThrow();

    expect(readdirSync(fixture.osmosDir)).toEqual(["osmos.json"]);
    expect(lstatSync(fixture.configPath).isDirectory()).toBe(true);
  });
});
