// Part of #517
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { join } from "node:path";

import { mkdirSync, writeFileSync } from "../src/safe-fs.js";
import { prepareManagedServerStart, startServer } from "../src/server.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const TEST_KEY = { name: "msrc-wl" };
const MANAGED_KEY = { name: "msrc-managed" };

function mockSpawnedProcess(pid: number): childProcess.ChildProcessWithoutNullStreams {
  return {
    pid,
    unref: () => undefined,
  } as unknown as childProcess.ChildProcessWithoutNullStreams;
}

function mockSpawnImplementation(pid: number): typeof childProcess.spawn {
  return (() => mockSpawnedProcess(pid)) as unknown as typeof childProcess.spawn;
}

function mockReadinessFetch(): ReturnType<typeof spyOn<typeof globalThis, "fetch">> {
  let fetchCalls = 0;
  return spyOn(globalThis, "fetch").mockImplementation((() => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return Promise.reject(new Error("connection refused"));
    }
    return Promise.resolve(new Response("ok", { status: 200 }));
  }) as unknown as typeof fetch);
}

interface ModelSourceStartCapture {
  result: Awaited<ReturnType<typeof startServer>>;
  spawnCalls: number;
  fetchCalls: number;
}

async function startModelSourceWorkload(extraArgs: string[]): Promise<ModelSourceStartCapture> {
  const spawnSpy = spyOn(childProcess, "spawn").mockImplementation(
    mockSpawnImplementation(process.pid),
  );
  const fetchSpy = mockReadinessFetch();
  try {
    const result = await startServer({ key: TEST_KEY, target: "Demo/demo.gguf", extraArgs });
    return {
      result,
      spawnCalls: spawnSpy.mock.calls.length,
      fetchCalls: fetchSpy.mock.calls.length,
    };
  } finally {
    spawnSpy.mockRestore();
    fetchSpy.mockRestore();
  }
}

function prepareManaged(extraArgs: string[]): ReturnType<typeof prepareManagedServerStart> {
  return prepareManagedServerStart({
    key: MANAGED_KEY,
    target: "Demo/demo.gguf",
    extraArgs,
    engineScope: null,
  });
}

describe("server.startServer model-source flag refusal (#517)", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [k, v] of Object.entries(envForTemp(temp))) {
      if (v !== undefined) process.env[k] = v;
    }
    process.env["LLAMA_CPP_HOST"] = "127.0.0.1";
    process.env["LLAMA_CPP_PORT"] = "8091";
    const binDir = join(temp.devStorage, "fake-bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "llama-server"), "#!/bin/sh\nexit 0\n");
    process.env["LLAMA_CPP_BIN"] = binDir;
    const modelDir = join(temp.modelsDir, "Demo");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "demo.gguf"), "");
    const draftDir = join(temp.modelsDir, "drafters");
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, "d.gguf"), "");
    mkdirSync(temp.runtimeDir, { recursive: true });
  });

  afterEach(() => {
    process.env = originalEnv;
    temp.cleanup();
  });

  test.each([
    ["-m", "/elsewhere/other.gguf"],
    ["--model", "/elsewhere/other.gguf"],
    ["-mu", "https://example.invalid/x.gguf"],
    ["--model-url", "https://example.invalid/x.gguf"],
    ["-hf", "org/repo"],
    ["-hfr", "org/repo"],
    ["--hf-repo", "org/repo"],
    ["-dr", "org/repo"],
    ["--docker-repo", "org/repo"],
  ])(
    "startServer refuses the separate model-source flag %s before any probe or spawn",
    async (flag: string, value: string) => {
      const { result, spawnCalls, fetchCalls } = await startModelSourceWorkload([flag, value]);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/model-source flag/);
      expect(result.error).toContain(flag);
      expect(spawnCalls).toBe(0);
      expect(fetchCalls).toBe(0);
    },
  );

  test.each([
    [["--model=/elsewhere/other.gguf"], "--model"],
    [["-m=/elsewhere/other.gguf"], "-m"],
    [["--hf-repo=org/repo"], "--hf-repo"],
    [["--model_url=https://example.invalid/x.gguf"], "--model-url"],
    [["--hf_repo", "org/repo"], "--hf-repo"],
  ])(
    "startServer reports the normalized model-source flag %s",
    async (extraArgs: string[], normalizedFlag: string) => {
      const { result, spawnCalls, fetchCalls } = await startModelSourceWorkload(extraArgs);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/model-source flag/);
      expect(result.error).toContain(normalizedFlag);
      expect(spawnCalls).toBe(0);
      expect(fetchCalls).toBe(0);
    },
  );

  test("startServer reports the first model-source flag offender", async () => {
    const { result, spawnCalls, fetchCalls } = await startModelSourceWorkload([
      "-hf",
      "org/a",
      "-m",
      "/x.gguf",
    ]);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/model-source flag -hf\b/);
    expect(spawnCalls).toBe(0);
    expect(fetchCalls).toBe(0);
  });

  test.each([
    ["-hf org/repo", ["-hf", "org/repo"]],
    ["--hf_repo=org/repo", ["--hf_repo=org/repo"]],
    ["-mu https://example.invalid/x.gguf", ["-mu", "https://example.invalid/x.gguf"]],
    ["-dr org/repo", ["-dr", "org/repo"]],
  ])(
    "prepareManagedServerStart refuses the model-source flag %s as unavailable",
    (_label: string, extraArgs: string[]) => {
      const prepared = prepareManaged(extraArgs);
      expect("result" in prepared).toBe(true);
      if (!("result" in prepared)) {
        throw new Error("expected a managed start refusal");
      }
      expect(prepared.result.ok).toBe(false);
      expect(prepared.result.error).toBe("ManagedModelOverrideUnavailable");
    },
  );

  test.each([
    ["-md", "drafters/d.gguf"],
    ["--model-draft", "drafters/d.gguf"],
    ["-hfd", "org/draft"],
    ["--hf-repo-draft", "org/draft"],
    ["-hff", "x.gguf"],
    ["--alias", "demo"],
  ])("guard: startServer still starts with the lookalike flag %s", async (flag, value) => {
    const { result, spawnCalls } = await startModelSourceWorkload([flag, value]);
    expect(result.ok).toBe(true);
    expect(spawnCalls).toBe(1);
  });

  test("guard: prepareManagedServerStart prepares a draft-model override", () => {
    const prepared = prepareManaged(["--model-draft", "drafters/d.gguf"]);
    expect("result" in prepared).toBe(false);
  });
});
