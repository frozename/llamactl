import type { ChildProcess } from "node:child_process";

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __ownedProcsForTests,
  __seedOwnedProcForTests,
  buildBootCommandForModelSpec,
  ensureModelServing,
  type ModelSpec,
  probeInference,
  teardownIfOwned,
  waitForHealthyBoot,
} from "../src/index.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, timeoutMs: number, stepMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return pred();
}

function baseModel(overrides: Partial<ModelSpec>): ModelSpec {
  return {
    name: "test",
    gguf_path: "/tmp/none.gguf",
    quant: "Q4",
    family: "test",
    size_params: "1b",
    host: "127.0.0.1",
    port: 65501,
    extra_args: [],
    ...overrides,
  };
}

describe("matrix lifecycle - engine dispatch", () => {
  test("omlx ModelSpec routes to ENGINES.omlx.buildBootCommand", () => {
    const spec: ModelSpec = {
      name: "qwen3-8b-mlx-4bit",
      engine: "omlx",
      gguf_path: "/tmp/unused.gguf",
      family: "qwen-3",
      quant: "MLX-4bit",
      size_params: "8B",
      host: "127.0.0.1",
      port: 8094,
      binary: "/usr/bin/true",
      mlx_model_dir: "/tmp/mlx",
      extra_args: ["--max-concurrent-requests", "1"],
      start_args: [],
    };
    const prevRuntimeDir = process.env["LLAMACTL_RUNTIME_DIR"];
    process.env["LLAMACTL_RUNTIME_DIR"] = "/tmp/runtime";
    try {
      const built = buildBootCommandForModelSpec(spec);
      expect(built.args[0]).toBe("serve");
      expect(built.args).toContain("--model-dir");
      expect(built.args).toContain("/tmp/runtime/workloads/qwen3-8b-mlx-4bit/.omlx/models");
    } finally {
      if (prevRuntimeDir === undefined) delete process.env["LLAMACTL_RUNTIME_DIR"];
      else process.env["LLAMACTL_RUNTIME_DIR"] = prevRuntimeDir;
    }
  });

  test("omlx ModelSpec without mlx_model_dir uses the per-workload isolated model dir under LOCAL_AI_RUNTIME_DIR", () => {
    const spec: ModelSpec = {
      name: "qwen3-8b-mlx-4bit",
      engine: "omlx",
      gguf_path: "/tmp/unused.gguf",
      family: "qwen-3",
      quant: "MLX-4bit",
      size_params: "8B",
      host: "127.0.0.1",
      port: 8094,
      binary: "/usr/bin/true",
      extra_args: ["--max-concurrent-requests", "1"],
      start_args: [],
    };
    const prevModels = process.env["LLAMA_CPP_MODELS"];
    const prevLocalRuntimeDir = process.env["LOCAL_AI_RUNTIME_DIR"];
    const prevLlamactlRuntimeDir = process.env["LLAMACTL_RUNTIME_DIR"];
    const root = mkdtempSync(join(tmpdir(), "llamactl-lifecycle-runtime-"));
    // LLAMA_CPP_MODELS is only the root for the hostedModel escape check and is never written.
    process.env["LLAMA_CPP_MODELS"] = "/tmp/models";
    process.env["LOCAL_AI_RUNTIME_DIR"] = root;
    delete process.env["LLAMACTL_RUNTIME_DIR"];
    try {
      const built = buildBootCommandForModelSpec(spec);
      const modelDirIdx = built.args.indexOf("--model-dir");
      expect(modelDirIdx).toBeGreaterThan(-1);
      expect(built.args[modelDirIdx + 1]).toBe(
        join(root, "workloads", "qwen3-8b-mlx-4bit", ".omlx", "models"),
      );
      expect(existsSync(join(root, "workloads", "qwen3-8b-mlx-4bit"))).toBe(true);
    } finally {
      if (prevModels === undefined) delete process.env["LLAMA_CPP_MODELS"];
      else process.env["LLAMA_CPP_MODELS"] = prevModels;
      if (prevLocalRuntimeDir === undefined) delete process.env["LOCAL_AI_RUNTIME_DIR"];
      else process.env["LOCAL_AI_RUNTIME_DIR"] = prevLocalRuntimeDir;
      if (prevLlamactlRuntimeDir === undefined) delete process.env["LLAMACTL_RUNTIME_DIR"];
      else process.env["LLAMACTL_RUNTIME_DIR"] = prevLlamactlRuntimeDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("default engine (undefined) routes to llama.cpp path (back-compat)", () => {
    const spec: ModelSpec = {
      name: "granite-3b-Q8",
      family: "granite",
      quant: "Q8_0",
      size_params: "3B",
      host: "127.0.0.1",
      port: 8085,
      binary: "/usr/bin/true",
      gguf_path: "/tmp/granite-3b-Q8.gguf",
      extra_args: [],
      start_args: [],
    };
    const built = buildBootCommandForModelSpec(spec);
    expect(built.binary).toBe("/usr/bin/true");
    expect(built.args).toContain("--port");
  });
});

describe("ensureModelServing", () => {
  test("returns owned=false when server already responds to /health", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve(new Response("ok", { status: 200 }))) as unknown as typeof fetch;
    try {
      const boot = await ensureModelServing(baseModel({ managed: true, binary: "/nonexistent" }));
      expect(boot.owned).toBe(false);
      expect(boot.proc).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("throws when managed=false and /health is unreachable", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
    try {
      await ensureModelServing(baseModel({ managed: false })).then(
        () => {
          throw new Error("expected ensureModelServing to reject");
        },
        (error: unknown) => {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain("not reachable");
        },
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("throws when managed=true but binary path does not exist", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
    try {
      await ensureModelServing(baseModel({ managed: true, binary: "/nonexistent-binary" })).then(
        () => {
          throw new Error("expected ensureModelServing to reject");
        },
        (error: unknown) => {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain("binary not found");
        },
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("throws when managed spawn passes /health but /v1 boot-probe fails", async () => {
    const origFetch = globalThis.fetch;
    let healthChecks = 0;
    globalThis.fetch = ((input: Request | string | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/health")) {
        healthChecks += 1;
        if (healthChecks === 1) return Promise.reject(new Error("ECONNREFUSED"));
        return Promise.resolve(new Response("ok", { status: 200 }));
      }
      if (url.endsWith("/v1/chat/completions")) {
        return Promise.resolve(new Response("nope", { status: 500 }));
      }
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    }) as unknown as typeof fetch;
    try {
      await ensureModelServing(
        baseModel({ managed: true, binary: "/bin/sleep", start_args: ["1000"], port: 65502 }),
      ).then(
        () => {
          throw new Error("expected ensureModelServing to reject");
        },
        (error: unknown) => {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain("/v1 boot-probe failed");
        },
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("probeInference", () => {
  test("returns true when /v1 responds with valid JSON", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )) as unknown as typeof fetch;
    try {
      expect(await probeInference("127.0.0.1", 65501, 1000)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("returns false when /v1 responds 500 or fetch throws", async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (() =>
        Promise.resolve(new Response("nope", { status: 500 }))) as unknown as typeof fetch;
      expect(await probeInference("127.0.0.1", 65501, 1000)).toBe(false);

      globalThis.fetch = (() =>
        Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
      expect(await probeInference("127.0.0.1", 65501, 1000)).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("waitForHealthyBoot", () => {
  // A SIGTERM/SIGKILL-killed llama-server keeps exitCode === null and reports
  // the death only in signalCode. The boot wait must observe that (via hasExited)
  // and fail promptly instead of spinning until HEALTH_TIMEOUT_MS (120s).
  test("detects a signal-killed server (exitCode null, signalCode set) promptly", async () => {
    const proc = {
      exitCode: null,
      signalCode: "SIGKILL",
      kill: () => false,
    } as unknown as ChildProcess;
    // Port 1 is closed so pingHealth never succeeds; on the unfixed code this
    // spins to the 120s timeout instead of catching the signal death.
    const model = { name: "fake", host: "127.0.0.1", port: 1 } as unknown as ModelSpec;
    let caught: unknown;
    try {
      await waitForHealthyBoot(model, proc, ["boom"]);
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toMatch(/SIGKILL|signal/i);
  }, 10_000);
});

describe("teardownIfOwned", () => {
  test("no-op when owned=false", async () => {
    await teardownIfOwned({ owned: false, proc: null });
  });

  test("no-op when proc already exited", async () => {
    const proc = { exitCode: 0, signalCode: null, kill: () => false } as unknown as ChildProcess;
    await teardownIfOwned({ owned: true, proc });
  });

  test("removes owned proc from the tracked set", async () => {
    let exitCode: number | null = null;
    const proc = {
      get exitCode() {
        return exitCode;
      },
      signalCode: null,
      kill: () => {
        exitCode = 0;
        return true;
      },
    } as unknown as ChildProcess;
    __seedOwnedProcForTests(proc);
    expect(__ownedProcsForTests().has(proc)).toBe(true);
    await teardownIfOwned({ owned: true, proc });
    expect(__ownedProcsForTests().has(proc)).toBe(false);
  });

  // Real process-tree teardown: owned servers (e.g. oMLX) fork worker
  // subprocesses, so a teardown that signals only the direct child orphans
  // them. ensureModelServing spawns owned procs `detached: true` (their own
  // process-group leader); teardownIfOwned must signal the whole group.
  test("reaps a forked grandchild of an owned detached proc (no orphan)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-lifecycle-pgid-"));
    const gpidFile = join(dir, "grandchild.pid");
    // detached: true mirrors ensureModelServing's spawn so `proc` is a
    // process-group leader (pgid === pid). The parent backgrounds a long-lived
    // grandchild (models the oMLX worker) and waits so it stays alive.
    const proc = spawn("bash", ["-c", `sleep 600 & echo $! > "${gpidFile}"; wait`], {
      stdio: "pipe",
      detached: true,
    });
    try {
      const wrote = await waitUntil(
        () => existsSync(gpidFile) && readFileSync(gpidFile, "utf8").trim() !== "",
        5000,
      );
      expect(wrote).toBe(true);
      const grandchildPid = Number.parseInt(readFileSync(gpidFile, "utf8").trim(), 10);
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      await teardownIfOwned({ owned: true, proc });

      // The group signal reaps the grandchild too. Pre-fix (direct-child kill)
      // the grandchild survived as an orphan and this assertion failed.
      expect(await waitUntil(() => !isAlive(grandchildPid), 4000)).toBe(true);
      if (proc.pid !== undefined) {
        expect(isAlive(proc.pid)).toBe(false);
      }
    } finally {
      // Safety net so a failed assertion never leaks the process tree.
      if (proc.pid) {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          // Safety-net cleanup is best effort after assertions fail.
        }
      }
      try {
        if (existsSync(gpidFile)) {
          const g = Number.parseInt(readFileSync(gpidFile, "utf8").trim(), 10);
          if (Number.isInteger(g) && g > 0) process.kill(g, "SIGKILL");
        }
      } catch {
        // Safety-net cleanup is best effort after assertions fail.
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
