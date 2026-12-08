// Part of #806: LLAMACTL_ENGINE_SCOPE=require refuses the agent keep-alive worker's unscoped direct spawn
import {
  createEngineScopeLauncher,
  type EngineScopeLauncher,
  getEngineScopeLauncher,
  setEngineScopeLauncher,
} from "@llamactl/core/engines/scope";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { router } from "../../src/router.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const TARGET = "Uncatalogued-GGUF/x.gguf";
const REQUIRED_REFUSAL =
  "keep-alive start: engine scope required (keep-alive worker has no scoped launch); refusing direct spawn";
const SUPERVISOR_TIMEOUT = "supervisor did not register a PID within 2s";

const originalEnv = { ...process.env };
let root = "";
let runtimeDir = "";
let marker = "";
let savedLauncher: EngineScopeLauncher | null = null;

function keepAliveStart(
  target: string,
): ReturnType<ReturnType<typeof router.createCaller>["keepAliveStart"]> {
  return router.createCaller({}).keepAliveStart({ target });
}

async function waitForMarker(timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(marker)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return existsSync(marker);
}

async function expectNoWorkerAfterRefusal(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(existsSync(marker)).toBe(false);
}

beforeEach(() => {
  savedLauncher = getEngineScopeLauncher();
  root = mkdtempSync(join(tmpdir(), "llamactl-keep-alive-start-scope-require-"));
  const modelsDir = join(root, "models");
  const binDir = join(root, "bin");
  const homeDir = join(root, "home");
  runtimeDir = join(root, "runtime");
  marker = join(root, "keep-alive-worker.marker");
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const entry = join(homeDir, "packages", "cli", "src", "bin.ts");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`,
  );
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(root, "residency", "operations.sqlite"),
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_NODE_NAME: "local",
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "missing-custom-catalog.tsv"),
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
    LLAMACTL_HOME: homeDir,
  });
  Reflect.deleteProperty(process.env, "LOCAL_AI_SOURCE_MODEL");
});

afterEach(() => {
  setEngineScopeLauncher(savedLauncher);
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("#806 keepAliveStart required engine scope", () => {
  test("R1: require mode refuses the unscoped worker before spawn", async () => {
    setEngineScopeLauncher(createEngineScopeLauncher({ required: true }));
    expect(await keepAliveStart(TARGET)).toEqual({
      ok: false,
      pid: null,
      error: REQUIRED_REFUSAL,
    });
    await expectNoWorkerAfterRefusal();
  });

  test("R2: require mode refuses without rewriting a stale keep-alive pid record", async () => {
    setEngineScopeLauncher(createEngineScopeLauncher({ required: true }));
    const record = join(runtimeDir, "llama-keep-alive.pid");
    const bytes = "999999\n";
    writeFileSync(record, bytes);
    expect(await keepAliveStart(TARGET)).toEqual({
      ok: false,
      pid: null,
      error: REQUIRED_REFUSAL,
    });
    expect(existsSync(record)).toBe(true);
    expect(readFileSync(record, "utf8")).toBe(bytes);
    await expectNoWorkerAfterRefusal();
  });

  test("G1: an optional launcher still falls through to the legacy direct spawn", async () => {
    setEngineScopeLauncher(createEngineScopeLauncher({}));
    const result = await keepAliveStart(TARGET);
    expect(result.error).toBe(SUPERVISOR_TIMEOUT);
    expect(await waitForMarker()).toBe(true);
  }, 20_000);

  test("G2: no launcher still falls through to the legacy direct spawn", async () => {
    setEngineScopeLauncher(null);
    const result = await keepAliveStart(TARGET);
    expect(result.error).toBe(SUPERVISOR_TIMEOUT);
    expect(await waitForMarker()).toBe(true);
  }, 20_000);
});
