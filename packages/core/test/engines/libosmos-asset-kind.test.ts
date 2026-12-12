// Part of #557
/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void; prepareLaunch failure assertions must await it per the #557 test contract. */
// RED pins for #557: --picks is a picks-map file and --dspark is a drafter
// asset directory. Symlinks are followed, existence is still checked first,
// and a refused relaunch must leave the previous osmos.json untouched.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type {
  EngineAdapter,
  EngineBootEnv,
  EngineName,
  ModelHostSpecForEngine,
} from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const adapter = (ENGINES as Record<string, EngineAdapter | undefined>)["libosmos"];

const dir = mkdtempSync(join(tmpdir(), "libosmos-asset-kind-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const binary = join(dir, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(dir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const modelsDir = join(dir, "models");
const REL = "kind-family/kind-model.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");
mkdirSync(join(modelsDir, "picks", "as-dir"), { recursive: true });
writeFileSync(join(modelsDir, "picks", "picks.bin"), "");
mkdirSync(join(modelsDir, "dspark", "dspark-iq2xs"), { recursive: true });
writeFileSync(join(modelsDir, "dspark", "dspark-iq2xs", "dspark.json"), "");
writeFileSync(join(modelsDir, "dspark", "dspark-iq2xs", "dspark.bin"), "");
writeFileSync(join(modelsDir, "dspark", "drafter.gguf"), "");
mkdirSync(join(modelsDir, "links"), { recursive: true });
symlinkSync(join("..", "picks", "as-dir"), join(modelsDir, "links", "picks-dir-link"));
symlinkSync(join("..", "picks", "picks.bin"), join(modelsDir, "links", "picks-file-link"));
symlinkSync(join("..", "dspark", "drafter.gguf"), join(modelsDir, "links", "dspark-file-link"));
symlinkSync(join("..", "dspark", "dspark-iq2xs"), join(modelsDir, "links", "dspark-dir-link"));

const LIBOSMOS = "libosmos" as EngineName;
const BASE_ARGS = ["--max-context", "65536"];

const spec: ModelHostSpecForEngine = {
  engine: LIBOSMOS,
  binary,
  endpoint: { host: "127.0.0.1", port: 8084 },
  hostedModels: [{ rel: REL }],
  extraArgs: BASE_ARGS,
  timeoutSeconds: 60,
};

const prep = (s: ModelHostSpecForEngine, e: EngineBootEnv): Promise<void> =>
  Promise.resolve().then(() => adapter!.prepareLaunch!(s, e));

const runtimeDirFor = (workloadName: string): string => join(dir, `rt-${workloadName}`);

const bootEnv = (runtimeDir: string, workloadName: string): EngineBootEnv => ({
  LLAMACTL_MODELS_DIR: modelsDir,
  LLAMACTL_RUNTIME_DIR: runtimeDir,
  workloadName,
});

const launch = (workloadName: string, assetArgs: string[]): Promise<void> =>
  prep(
    { ...spec, extraArgs: [...BASE_ARGS, ...assetArgs] },
    bootEnv(runtimeDirFor(workloadName), workloadName),
  );

const osmosJsonPath = (workloadName: string): string =>
  join(runtimeDirFor(workloadName), "workloads", workloadName, ".osmos", "osmos.json");

const readOsmosJson = (runtimeDir: string, workloadName: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(join(runtimeDir, "workloads", workloadName, ".osmos", "osmos.json"), "utf8"),
  ) as Record<string, unknown>;

const validation = (extraArgs: string[]): { ok: true } | { ok: false; error: string } =>
  adapter!.validateSpec({ ...spec, extraArgs });

describe("libosmos asset kinds", () => {
  test("K1: prepareLaunch rejects a relative directory --picks path", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "k1-picks-relative-directory";
    await expect(launch(workloadName, ["--picks", "picks/as-dir"])).rejects.toThrow(
      "libosmos requires --picks to be a regular file",
    );
    expect(existsSync(osmosJsonPath(workloadName))).toBe(false);
  });

  test("K2: prepareLaunch rejects an absolute directory --picks", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "k2-picks-absolute-directory";
    await expect(
      launch(workloadName, ["--picks", join(modelsDir, "picks", "as-dir")]),
    ).rejects.toThrow("libosmos requires --picks to be a regular file");
    expect(existsSync(osmosJsonPath(workloadName))).toBe(false);
  });

  test("K3: prepareLaunch rejects an inline --picks symlink to a directory", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "k3-picks-inline-directory-link";
    await expect(launch(workloadName, ["--picks=links/picks-dir-link"])).rejects.toThrow(
      "libosmos requires --picks to be a regular file",
    );
    expect(existsSync(osmosJsonPath(workloadName))).toBe(false);
  });

  test("K4: prepareLaunch rejects a relative file --dspark before writing osmos.json", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "k4-dspark-relative-file";
    await expect(
      launch(workloadName, ["--dspark", "dspark/drafter.gguf", "--budget", "80"]),
    ).rejects.toThrow("libosmos requires --dspark to be a directory");
    expect(existsSync(osmosJsonPath(workloadName))).toBe(false);
  });

  test("K5: prepareLaunch rejects an absolute file --dspark", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "k5-dspark-absolute-file";
    await expect(
      launch(workloadName, ["--dspark", join(modelsDir, "dspark", "drafter.gguf")]),
    ).rejects.toThrow("libosmos requires --dspark to be a directory");
    expect(existsSync(osmosJsonPath(workloadName))).toBe(false);
  });

  test("K6: prepareLaunch rejects a --dspark symlink to a file", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "k6-dspark-file-link";
    await expect(launch(workloadName, ["--dspark", "links/dspark-file-link"])).rejects.toThrow(
      "libosmos requires --dspark to be a directory",
    );
    expect(existsSync(osmosJsonPath(workloadName))).toBe(false);
  });

  test("K7: a refused relaunch keeps the old osmos.json and no temp file", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "k7-refused-relaunch";
    await launch(workloadName, ["--picks", "picks/picks.bin"]);
    const configPath = osmosJsonPath(workloadName);
    const before = readFileSync(configPath);
    await expect(launch(workloadName, ["--picks", "picks/as-dir"])).rejects.toThrow(
      "libosmos requires --picks to be a regular file",
    );
    expect(readFileSync(configPath).equals(before)).toBe(true);
    const leftovers = readdirSync(dirname(configPath)).filter((entry) =>
      entry.startsWith(".osmos.json.tmp-"),
    );
    expect(leftovers).toEqual([]);
  });

  test("K8: the kind refusal names the operator-supplied path", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const refusal = async (workloadName: string, assetArgs: string[]): Promise<string> => {
      try {
        await launch(workloadName, assetArgs);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error(`expected ${workloadName} to be refused`);
    };

    const picks = await refusal("k8-picks-names-path", ["--picks", "picks/as-dir"]);
    expect(picks).toBe(
      "libosmos requires --picks to be a regular file (osmos-serve reads it as a ranking file): picks/as-dir",
    );
    expect(picks.endsWith(": picks/as-dir")).toBe(true);
    expect(picks).not.toContain(modelsDir);

    const dspark = await refusal("k8-dspark-names-path", ["--dspark", "dspark/drafter.gguf"]);
    expect(dspark).toBe(
      "libosmos requires --dspark to be a directory (osmos-serve loads the drafter from a directory): dspark/drafter.gguf",
    );
    expect(dspark.endsWith(": dspark/drafter.gguf")).toBe(true);
    expect(dspark).not.toContain(modelsDir);
  });

  test("G1: prepareLaunch accepts a regular relative --picks file", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "g1-picks-file";
    await launch(workloadName, ["--picks", "picks/picks.bin"]);
    expect(readOsmosJson(runtimeDirFor(workloadName), workloadName)["picks"]).toBe(
      join(modelsDir, "picks", "picks.bin"),
    );
  });

  test("G2: prepareLaunch accepts a --picks symlink to a regular file", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    await launch("g2-picks-file-link", ["--picks", "links/picks-file-link"]);
  });

  test("G3: prepareLaunch accepts a directory --dspark and maps its budget", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "g3-dspark-directory";
    await launch(workloadName, ["--dspark", "dspark/dspark-iq2xs", "--budget", "80"]);
    const parsed = readOsmosJson(runtimeDirFor(workloadName), workloadName);
    expect(parsed["drafter"]).toBe(join(modelsDir, "dspark", "dspark-iq2xs"));
    expect(parsed["drafted_budget_gib"]).toBe(80);
  });

  test("G4: prepareLaunch accepts a --dspark symlink to a directory", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    await launch("g4-dspark-dir-link", ["--dspark", "links/dspark-dir-link"]);
  });

  test("G5: a missing --picks path still gets the existence refusal first", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    await expect(launch("g5-picks-missing", ["--picks", "picks/missing.bin"])).rejects.toThrow(
      "requires an existing --picks path",
    );
  });

  test("G6: validateSpec remains launch-agnostic about asset kinds", () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    expect(validation([...BASE_ARGS, "--picks", "picks/as-dir"])).toEqual({ ok: true });
    expect(validation([...BASE_ARGS, "--dspark", "dspark/drafter.gguf"])).toEqual({ ok: true });
  });
});
