/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects matcher is typed as void; prepareLaunch failure assertions must await it per the #557 test contract. */
// RED pins for #557: --budget is either "auto" or a canonical decimal GiB
// value. Number() coercion must not smuggle hex, exponent, whitespace, or
// non-canonical decimal spellings into osmos.json.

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
  readFileSync,
  rmSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const adapter = (ENGINES as Record<string, EngineAdapter | undefined>)["libosmos"];

const dir = mkdtempSync(join(tmpdir(), "libosmos-budget-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const binary = join(dir, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(dir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const modelsDir = join(dir, "models");
const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
mkdirSync(dirname(join(modelsDir, REL)), { recursive: true });
writeFileSync(join(modelsDir, REL), "");
mkdirSync(join(modelsDir, "dspark"), { recursive: true });
mkdirSync(join(modelsDir, "dspark", "drafter.gguf"), { recursive: true });
writeFileSync(join(modelsDir, "dspark", "drafter.gguf", "dspark.json"), "");
writeFileSync(join(modelsDir, "dspark", "drafter.gguf", "dspark.bin"), "");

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

const bootEnv = (workloadName: string): EngineBootEnv => ({
  LLAMACTL_MODELS_DIR: modelsDir,
  LLAMACTL_RUNTIME_DIR: join(dir, `rt-${workloadName}`),
  workloadName,
});

const osmosJsonPath = (workloadName: string): string =>
  join(dir, `rt-${workloadName}`, "workloads", workloadName, ".osmos", "osmos.json");

const readOsmosJson = (workloadName: string): Record<string, unknown> =>
  JSON.parse(readFileSync(osmosJsonPath(workloadName), "utf8")) as Record<string, unknown>;

const validation = (extraArgs: readonly string[]): { ok: true } | { ok: false; error: string } =>
  adapter!.validateSpec({ ...spec, extraArgs: [...extraArgs] });

const expectBudgetRefusal = (extraArgs: readonly string[]): void => {
  const result = validation(extraArgs);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain("--budget value must be");
};

describe("libosmos --budget validation", () => {
  test.each([
    ["0x50"],
    ["1e2"],
    ["8e1"],
    [" 80"],
    ["80 "],
    ["\t80"],
    ["+80"],
    ["080"],
    ["80."],
    [".5"],
    ["0b1010000"],
    ["0o120"],
  ] as const)("R1: validateSpec refuses coerced separate budget %s", (value) => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    expectBudgetRefusal([...BASE_ARGS, "--budget", value]);
  });

  test.each([["0x50"], ["1e2"]] as const)(
    "R2: validateSpec refuses coerced inline budget %s",
    (value) => {
      expect(adapter?.name).toBe("libosmos" as EngineName);
      expectBudgetRefusal([...BASE_ARGS, `--budget=${value}`]);
    },
  );

  test("R3: validateSpec refuses a coerced budget with a drafter", () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    expectBudgetRefusal([...BASE_ARGS, "--dspark", "dspark/drafter.gguf", "--budget", "1e2"]);
  });

  test("R4: prepareLaunch refuses a coerced budget before writing osmos.json", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "budget-r4-hex";
    await expect(
      prep({ ...spec, extraArgs: [...BASE_ARGS, "--budget", "0x50"] }, bootEnv(workloadName)),
    ).rejects.toThrow("--budget value must be");
    expect(existsSync(osmosJsonPath(workloadName))).toBe(false);
  });

  test.each([["80"], ["102"], ["100"], ["0.5"], ["80.5"], ["auto"]] as const)(
    "G1: validateSpec accepts canonical budget %s",
    (value) => {
      expect(adapter?.name).toBe("libosmos" as EngineName);
      expect(validation([...BASE_ARGS, "--budget", value])).toEqual({ ok: true });
    },
  );

  test("G2: prepareLaunch writes a decimal undrafted budget", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "budget-g2-decimal";
    await prep({ ...spec, extraArgs: [...BASE_ARGS, "--budget", "80.5"] }, bootEnv(workloadName));
    expect(readOsmosJson(workloadName)["budget_gib"]).toBe(80.5);
  });

  test("G3: prepareLaunch writes a decimal drafted budget", async () => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    const workloadName = "budget-g3-drafted";
    await prep(
      {
        ...spec,
        extraArgs: [...BASE_ARGS, "--dspark", "dspark/drafter.gguf", "--budget", "80.5"],
      },
      bootEnv(workloadName),
    );
    const parsed = readOsmosJson(workloadName);
    expect(parsed["drafted_budget_gib"]).toBe(80.5);
    expect(parsed["budget_gib"]).toBeUndefined();
  });

  test.each([
    ["zero", ["--budget", "0"]],
    ["zero decimal", ["--budget", "0.0"]],
    ["negative", ["--budget", "-3"]],
    ["non-numeric", ["--budget", "x"]],
    ["empty", ["--budget="]],
    ["Infinity", ["--budget", "Infinity"]],
    ["integer overflow", ["--budget", "9".repeat(400)]],
  ] as const)("G4: validateSpec still refuses %s budget", (_name, budgetArgs) => {
    expect(adapter?.name).toBe("libosmos" as EngineName);
    expectBudgetRefusal([...BASE_ARGS, ...budgetArgs]);
  });
});
