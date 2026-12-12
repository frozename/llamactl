import type { bench } from "@llamactl/core";

import { spawn, type Subprocess } from "bun";

import type { WriteStream } from "./safe-fs.js";

import { launchGateRefusal } from "./matrix/launch-gate.js";
import { createWriteStream } from "./safe-fs.js";

export interface ServerOptions {
  modelPath: string;
  catalogName?: string;
  port: number;
  ub: 256 | 512;
  ctxSize?: number;
  flashAttn?: boolean;
}

export function buildServerArgs(opts: ServerOptions): string[] {
  const args = [
    "--host",
    "127.0.0.1",
    "--port",
    String(opts.port),
    "--model",
    opts.modelPath,
    "--ctx-size",
    String(opts.ctxSize ?? 8192),
    "--no-warmup",
    "-np",
    "1",
    "-ngl",
    "999",
    "--flash-attn",
    opts.flashAttn === false ? "off" : "on",
    "-ub",
    String(opts.ub),
  ];
  return args;
}

export interface SpawnedServer {
  proc: Subprocess;
  url: string;
  logPath: string;
}

async function pipeStream(stream: ReadableStream<Uint8Array>, writer: WriteStream): Promise<void> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      writer.write(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function spawnServer(binary: string, opts: ServerOptions, logPath: string): SpawnedServer {
  const lease: bench.BenchLease = {};
  const refusal = launchGateRefusal(opts.catalogName ?? opts.modelPath, opts.modelPath, lease);
  if (refusal) throw new Error(refusal);
  let proc;
  try {
    proc = spawn([binary, ...buildServerArgs(opts)], {
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    lease.release?.();
    throw error;
  }
  if (lease.release) {
    void proc.exited.then(lease.release).catch((err: unknown) => {
      console.warn("Could not release the exclusive evaluation group", err);
    });
  }
  const log = createWriteStream(logPath, { flags: "a" });
  void pipeStream(proc.stdout, log);
  void pipeStream(proc.stderr, log);
  return { proc, url: `http://127.0.0.1:${String(opts.port)}`, logPath };
}

export async function waitForHealth(
  url: string,
  proc: Subprocess,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`server died during startup (exit code ${String(proc.exitCode)})`);
    }
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.status === 200) return;
    } catch {
      // not up yet
    }
    await Bun.sleep(500);
  }
  throw new Error(`server failed health within ${String(timeoutMs)}ms`);
}

export async function killServer(s: SpawnedServer): Promise<void> {
  s.proc.kill("SIGTERM");
  try {
    await s.proc.exited;
  } catch {
    // fine
  }
}
