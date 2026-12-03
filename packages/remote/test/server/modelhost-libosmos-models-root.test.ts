// #557 RED: a libosmos launch must use resolveEnv's models root when neither
// models env var is set, without changing llama.cpp's legacy /tmp fallback.

import type { spawn as nodeSpawn } from "node:child_process";

import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { resolveEnv } from "../../../core/src/env.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { startModelHost } from "../../src/server/modelhost.js";

const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
const PACK = "DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005";

let tmp = "";
let binDir = "";
let runtimeDir = "";
let libosmosPort = 0;
let llamacppPort = 0;

async function freePort(): Promise<number> {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = probe.port!;
  await probe.stop();
  return port;
}

function libosmosManifest(name: string): Record<string, unknown> {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: { name },
    spec: {
      engine: "libosmos",
      node: "local",
      binary: join(binDir, "osmos-api"),
      endpoint: { host: "127.0.0.1", port: libosmosPort },
      hostedModels: [{ rel: REL }],
      extraArgs: ["--max-context", "65536"],
      restartPolicy: "Never",
      timeoutSeconds: 30,
    },
  };
}

function llamacppManifest(name: string): Record<string, unknown> {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: { name },
    spec: {
      engine: "llamacpp",
      node: "local",
      binary: join(binDir, "llama-server"),
      endpoint: { host: "127.0.0.1", port: llamacppPort },
      hostedModels: [{ rel: REL }],
      extraArgs: [],
      restartPolicy: "Never",
      timeoutSeconds: 30,
    },
  };
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env["LLAMACTL_MODELS_DIR"];
  delete env["LLAMA_CPP_MODELS"];
  delete env["LLAMACTL_TEST_PROFILE"];
  delete env["LLAMA_CPP_ROOT"];
  delete env["LLAMACTL_RUNTIME_DIR"];
  delete env["LOCAL_AI_RUNTIME_DIR"];
  return env;
}

function workloadsDirFor(caseName: string): string {
  return join(tmp, "workload-stores", caseName);
}

function writeModelFile(modelsRoot: string): void {
  const path = join(modelsRoot, REL);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

function osmosJsonPath(name: string): string {
  return join(runtimeDir, "workloads", name, ".osmos", "osmos.json");
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-libosmos-models-root-"));
  binDir = join(tmp, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "osmos-api"), "", { mode: 0o755 });
  writeFileSync(join(binDir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(binDir, "llama-server"), "", { mode: 0o755 });
  libosmosPort = await freePort();
  llamacppPort = await freePort();
  runtimeDir = join(tmp, "runtime");
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test("a libosmos start with no models env var takes the models root from resolveEnv", async () => {
  const name = "libosmos-root-r1";
  const env = cleanEnv();
  env["LLAMA_CPP_ROOT"] = join(tmp, "llroot");
  const expectedModels = resolveEnv(env).LLAMA_CPP_MODELS;
  expect(expectedModels).toBe(join(tmp, "llroot", "models"));
  writeModelFile(expectedModels);

  let capturedBinary: string | undefined;
  let capturedArgs: readonly string[] | undefined;
  const spawn = mock((binary: string, args: readonly string[]) => {
    capturedBinary = binary;
    capturedArgs = args;
    return { pid: 4321 } as const;
  });
  const result = await startModelHost({
    key: { name },
    runtimeDir,
    workloadsDir: workloadsDirFor("r1"),
    env,
    manifest: libosmosManifest(name),
    spawn: spawn as unknown as typeof nodeSpawn,
    probeReady: () => Promise.resolve({ ready: true, modelIds: ["x"] }),
  }).catch((e: unknown) => ({ ok: false as const, pid: null, error: String(e) }));

  expect(result.ok).toBe(true);
  const configPath = osmosJsonPath(name);
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
    pack: PACK,
    model: join(expectedModels, REL),
    max_context: 65536,
  });
  expect(capturedBinary).toBe(join(binDir, "osmos-api"));
  expect(capturedArgs).toEqual([
    "--config",
    configPath,
    "--host",
    "127.0.0.1",
    "--port",
    String(libosmosPort),
  ]);
});

test("a libosmos start under LLAMACTL_TEST_PROFILE takes the profile models root", async () => {
  const name = "libosmos-root-r2";
  const env = cleanEnv();
  env["LLAMACTL_TEST_PROFILE"] = join(tmp, "profile");
  const expectedModels = resolveEnv(env).LLAMA_CPP_MODELS;
  expect(expectedModels).toBe(join(tmp, "profile", "ai-models/llama.cpp/models"));
  writeModelFile(expectedModels);

  let capturedBinary: string | undefined;
  let capturedArgs: readonly string[] | undefined;
  const spawn = mock((binary: string, args: readonly string[]) => {
    capturedBinary = binary;
    capturedArgs = args;
    return { pid: 4321 } as const;
  });
  const result = await startModelHost({
    key: { name },
    runtimeDir,
    workloadsDir: workloadsDirFor("r2"),
    env,
    manifest: libosmosManifest(name),
    spawn: spawn as unknown as typeof nodeSpawn,
    probeReady: () => Promise.resolve({ ready: true, modelIds: ["x"] }),
  }).catch((e: unknown) => ({ ok: false as const, pid: null, error: String(e) }));

  expect(result.ok).toBe(true);
  expect(JSON.parse(readFileSync(osmosJsonPath(name), "utf8"))).toEqual({
    pack: PACK,
    model: join(expectedModels, REL),
    max_context: 65536,
  });
  expect(capturedBinary).toBe(join(binDir, "osmos-api"));
  expect(capturedArgs).toEqual([
    "--config",
    osmosJsonPath(name),
    "--host",
    "127.0.0.1",
    "--port",
    String(libosmosPort),
  ]);
});

test("LLAMACTL_MODELS_DIR still wins over the resolved root", async () => {
  const name = "libosmos-root-g1";
  const env = cleanEnv();
  env["LLAMA_CPP_ROOT"] = join(tmp, "llroot2");
  env["LLAMACTL_MODELS_DIR"] = join(tmp, "explicit");
  writeModelFile(join(tmp, "llroot2", "models"));
  writeModelFile(join(tmp, "explicit"));

  let capturedBinary: string | undefined;
  let capturedArgs: readonly string[] | undefined;
  const spawn = mock((binary: string, args: readonly string[]) => {
    capturedBinary = binary;
    capturedArgs = args;
    return { pid: 4321 } as const;
  });
  const result = await startModelHost({
    key: { name },
    runtimeDir,
    workloadsDir: workloadsDirFor("g1"),
    env,
    manifest: libosmosManifest(name),
    spawn: spawn as unknown as typeof nodeSpawn,
    probeReady: () => Promise.resolve({ ready: true, modelIds: ["x"] }),
  }).catch((e: unknown) => ({ ok: false as const, pid: null, error: String(e) }));

  expect(result.ok).toBe(true);
  expect(JSON.parse(readFileSync(osmosJsonPath(name), "utf8"))).toEqual({
    pack: PACK,
    model: join(tmp, "explicit", REL),
    max_context: 65536,
  });
  expect(capturedBinary).toBe(join(binDir, "osmos-api"));
  expect(capturedArgs).toEqual([
    "--config",
    osmosJsonPath(name),
    "--host",
    "127.0.0.1",
    "--port",
    String(libosmosPort),
  ]);
});

test("a llamacpp ModelHost boot env keeps the /tmp/models fallback", async () => {
  const name = "llamacpp-root-g2";
  const env = cleanEnv();
  env["LLAMA_CPP_ROOT"] = join(tmp, "llroot");

  let capturedBinary: string | undefined;
  let capturedArgs: readonly string[] | undefined;
  const spawn = mock((binary: string, args: readonly string[]) => {
    capturedBinary = binary;
    capturedArgs = args;
    return { pid: 4321 } as const;
  });
  const result = await startModelHost({
    key: { name },
    runtimeDir,
    workloadsDir: workloadsDirFor("g2"),
    env,
    manifest: llamacppManifest(name),
    spawn: spawn as unknown as typeof nodeSpawn,
    probeReady: () => Promise.resolve({ ready: true, modelIds: ["x"] }),
  }).catch((e: unknown) => ({ ok: false as const, pid: null, error: String(e) }));

  expect(result.ok).toBe(true);
  expect(capturedBinary).toBe(join(binDir, "llama-server"));
  const modelIndex = (capturedArgs ?? []).indexOf("-m");
  expect(modelIndex).toBeGreaterThanOrEqual(0);
  expect(capturedArgs?.[modelIndex + 1]).toBe(resolve("/tmp/models", REL));
});
