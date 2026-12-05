import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveEnv } from "../src/env.js";
import { processStartMs } from "../src/pidIdentity.js";
import { startRpcServer, stopRpcServer } from "../src/rpcServer.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { guardJs } from "./fake-lifetime-guard.js";
import { reapFakeProcesses } from "./fake-process-reaper.js";

setDefaultTimeout(15000);

let tmp = "";
let resolved: ReturnType<typeof resolveEnv>;
let resolvedReady = false;
const origEnv = { ...process.env };
const FILE_LOADED_MS = Date.now();

const FAKE_RPC_SCRIPT = `#!/bin/bash
HOST=0.0.0.0
PORT=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
export FAKE_HOST="$HOST"
export FAKE_PORT="$PORT"
exec -a rpc-server bun -e "${guardJs()}const s=Bun.listen({hostname:process.env.FAKE_HOST,port:Number(process.env.FAKE_PORT),socket:{data(){},open(){},close(){},error(){}}});process.on('SIGTERM',()=>{s.stop();process.exit(0);});process.on('SIGINT',()=>{s.stop();process.exit(0);});await new Promise(()=>{});"
`;

const IDLE_RPC_SCRIPT = `#!/bin/bash
exec -a rpc-server bun -e "${guardJs()}process.env.FAKE_IDLE;process.on('SIGTERM',()=>process.exit(0));await new Promise(()=>{})"
`;

const startedPids = new Set<number>();

async function startTracked(
  opts: Parameters<typeof startRpcServer>[0],
): ReturnType<typeof startRpcServer> {
  const result = await startRpcServer(opts);
  if (result.pid !== null) startedPids.add(result.pid);
  return result;
}

function isLiveFakeRpcServer(pid: number): boolean {
  const res = spawnSync("ps", ["-ww", "-o", "stat=,command=", "-p", String(pid)], {
    encoding: "utf8",
  });
  const line = res.stdout.trim();
  if (res.status !== 0 || line === "" || line.startsWith("Z")) return false;
  const argv0 = line.split(/\s+/)[1] ?? "";
  if (argv0.slice(argv0.lastIndexOf("/") + 1) !== "rpc-server") return false;
  const startedMs = processStartMs(pid);
  return (
    (line.includes("FAKE_PORT") || line.includes("FAKE_IDLE")) &&
    startedMs !== null &&
    startedMs >= FILE_LOADED_MS - 1000
  );
}

function pickPort(): number {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data() {
        // probe-only listener; payloads are ignored
      },
      open() {
        // probe-only listener; connections are ignored
      },
      close() {
        // probe-only listener; nothing to release
      },
      error() {
        // probe-only listener; errors are ignored
      },
    },
  });
  const port = listener.port;
  listener.stop();
  return port;
}

async function stillAliveAfter(pid: number, ms: number): Promise<boolean> {
  await Bun.sleep(ms);
  return isLiveFakeRpcServer(pid);
}

function expectPid(pid: number | null): number {
  expect(pid).not.toBeNull();
  if (pid === null) throw new Error("startRpcServer returned a null pid");
  return pid;
}

function writeFake(script: string): void {
  writeFileSync(join(resolved.LLAMA_CPP_BIN, "rpc-server"), script, { mode: 0o755 });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-rpc-abort-release-"));
  const devStorage = join(tmp, "ds");
  const binDir = join(devStorage, "bin");
  const runtimeDir = join(devStorage, "ai-models", "local-ai");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(join(devStorage, "logs", "llama.cpp"), { recursive: true });
  process.env["DEV_STORAGE"] = devStorage;
  process.env["LLAMA_CPP_BIN"] = binDir;
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
  process.env["LLAMA_CPP_LOGS"] = join(devStorage, "logs", "llama.cpp");
  resolved = resolveEnv();
  resolvedReady = true;
});

afterEach(async () => {
  const pidFiles = resolvedReady ? [join(resolved.LOCAL_AI_RUNTIME_DIR, "rpc-server.pid")] : [];
  resolvedReady = false;
  process.env = { ...origEnv };
  if (tmp === "") return;
  const pids = [...startedPids];
  startedPids.clear();
  const survivors = await reapFakeProcesses({ scratch: tmp, pidFiles, pids });
  const leaked = pids.filter(isLiveFakeRpcServer);
  for (const pid of leaked) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  expect(survivors).toEqual([]);
  expect(leaked).toEqual([]);
});

describe("rpcServer abort release", () => {
  test("a ready rpc-server survives a later abort of the start signal", async () => {
    writeFake(FAKE_RPC_SCRIPT);
    const ac = new AbortController();
    const r = await startTracked({
      host: "127.0.0.1",
      port: pickPort(),
      timeoutSeconds: 5,
      signal: ac.signal,
    });
    expect(r.ok).toBe(true);
    const pid = expectPid(r.pid);

    ac.abort();
    expect(await stillAliveAfter(pid, 750)).toBe(true);

    const stopped = await stopRpcServer({ resolved });
    expect(stopped.stopped).toBe(true);
  });

  test("a timed-out rpc-server is left to the caller after a later abort", async () => {
    writeFake(IDLE_RPC_SCRIPT);
    const ac = new AbortController();
    const r = await startTracked({
      host: "127.0.0.1",
      port: pickPort(),
      timeoutSeconds: 1,
      signal: ac.signal,
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("readiness timeout");
    const pid = expectPid(r.pid);

    ac.abort();
    expect(await stillAliveAfter(pid, 750)).toBe(true);
  });

  test("aborting while readiness is pending still SIGTERMs the spawned rpc-server", async () => {
    writeFake(IDLE_RPC_SCRIPT);
    const ac = new AbortController();
    const r = await startTracked({
      host: "127.0.0.1",
      port: pickPort(),
      timeoutSeconds: 5,
      signal: ac.signal,
      onEvent: (e) => {
        if (e.type === "waiting") ac.abort();
      },
    });
    expect(r.ok).toBe(false);
    const pid = expectPid(r.pid);

    let alive = true;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      alive = isLiveFakeRpcServer(pid);
      if (!alive) break;
      await Bun.sleep(50);
    }
    expect(alive).toBe(false);
  });
});
