// Part of #557
/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void; prepareLaunch failure assertions must await it per the #557 test contract. */

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { EngineBootEnv, EngineName, ModelHostSpecForEngine } from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const adapter = ENGINES.libosmos;

const dir = mkdtempSync(join(tmpdir(), "libosmos-asset-root-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const binary = join(dir, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(dir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const modelsDir = join(dir, "models");
const REL = "asset-family/asset-model.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");
mkdirSync(join(modelsDir, "picks"), { recursive: true });
writeFileSync(join(modelsDir, "picks", "picks.bin"), "");
mkdirSync(join(modelsDir, "dspark", "dspark-iq2xs"), { recursive: true });
writeFileSync(join(modelsDir, "dspark", "dspark-iq2xs", "dspark.json"), "");
writeFileSync(join(modelsDir, "dspark", "dspark-iq2xs", "dspark.bin"), "");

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
  Promise.resolve().then(() => adapter.prepareLaunch!(s, e));

const bootEnv = (runtimeDir: string, workloadName: string): EngineBootEnv => ({
  LLAMACTL_MODELS_DIR: modelsDir,
  LLAMACTL_RUNTIME_DIR: runtimeDir,
  workloadName,
});

const validation = (extraArgs: string[]): { ok: true } | { ok: false; error: string } =>
  adapter.validateSpec({ ...spec, extraArgs });

const osmosJsonPath = (runtimeDir: string, workloadName: string): string =>
  join(runtimeDir, "workloads", workloadName, ".osmos", "osmos.json");

const readOsmosJson = (runtimeDir: string, workloadName: string): Record<string, unknown> =>
  JSON.parse(readFileSync(osmosJsonPath(runtimeDir, workloadName), "utf8")) as Record<
    string,
    unknown
  >;

const rootEscapes: [string, string[]][] = [
  ["r1-picks-root", [...BASE_ARGS, "--picks", "./"]],
  ["r2-dspark-root", [...BASE_ARGS, "--dspark", "sub/../"]],
  ["r3-inline-picks-root", [...BASE_ARGS, "--picks=a/b/../../"]],
];

describe("libosmos asset paths at the models root", () => {
  test("R1: validateSpec rejects a separate --picks path that is the models root", () => {
    expect(validation([...BASE_ARGS, "--picks", "./"])).toEqual({
      ok: false,
      error: "--picks path escapes models dir: ./",
    });
  });

  test("R2: validateSpec rejects a normalized --dspark path that is the models root", () => {
    const result = validation([...BASE_ARGS, "--dspark", "sub/../"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("--dspark path escapes models dir: sub/../");
  });

  test("R3: validateSpec rejects an inline --picks path that normalizes to the models root", () => {
    const result = validation([...BASE_ARGS, "--picks=a/b/../../"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("escapes models dir");
  });

  test("G1: prepareLaunch rejects models-root escapes before writing osmos.json", async () => {
    for (const [workloadName, extraArgs] of rootEscapes) {
      const runtimeDir = join(dir, `rt-${workloadName}`);
      await expect(prep({ ...spec, extraArgs }, bootEnv(runtimeDir, workloadName))).rejects.toThrow(
        "escapes models dir",
      );
      expect(existsSync(osmosJsonPath(runtimeDir, workloadName))).toBe(false);
    }
  });

  test("G2: a trailing slash on a real subdirectory stays legal", async () => {
    const extraArgs = [...BASE_ARGS, "--dspark", "dspark/dspark-iq2xs/", "--budget", "80"];
    expect(validation(extraArgs)).toEqual({ ok: true });

    const runtimeDir = join(dir, "rt-g2-trailing-slash-drafter");
    const workloadName = "g2-trailing-slash-drafter";
    await prep({ ...spec, extraArgs }, bootEnv(runtimeDir, workloadName));
    const parsed = readOsmosJson(runtimeDir, workloadName);
    expect(parsed["drafter"]).toBe(join(modelsDir, "dspark", "dspark-iq2xs"));
    expect(parsed["drafted_budget_gib"]).toBe(80);
  });

  test("G3: a --picks path that walks out and back in stays legal", () => {
    expect(validation([...BASE_ARGS, "--picks", "sub/../picks/picks.bin"])).toEqual({ ok: true });
  });

  test("G4: a bare --picks dot remains refused", () => {
    const result = validation([...BASE_ARGS, "--picks", "."]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("escapes models dir");
  });
});
