// Part of #806: LLAMACTL_ENGINE_SCOPE=require refuses the unscoped rpc-server direct spawn

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createEngineScopeLauncher,
  type EngineScopeLauncher,
  getEngineScopeLauncher,
  setEngineScopeLauncher,
} from "../src/engines/scope.js";
import { resolveEnv } from "../src/env.js";
import {
  type RpcServerEvent,
  startRpcServer,
  type StartRpcServerResult,
} from "../src/rpcServer.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

let tmp = "";
let marker = "";
let resolved: ReturnType<typeof resolveEnv>;
let savedLauncher: EngineScopeLauncher | null = null;
const origEnv = { ...process.env };

function pickPort(): number {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        socket.end();
      },
    },
  });
  const port = listener.port;
  listener.stop(true);
  return port;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function markerAppears(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(marker)) return true;
    await sleep(25);
  }
  return existsSync(marker);
}

function installRequiredLauncher(): void {
  setEngineScopeLauncher(createEngineScopeLauncher({ required: true, platform: () => "linux" }));
}

async function startFakeRpcServer(
  events: RpcServerEvent[],
): Promise<{ port: number; result: StartRpcServerResult }> {
  const port = pickPort();
  const result = await startRpcServer({
    port,
    host: "127.0.0.1",
    timeoutSeconds: 1,
    resolved,
    onEvent: (event) => events.push(event),
  });
  return { port, result };
}

async function expectDirectSpawnTimeout(events: RpcServerEvent[]): Promise<void> {
  const { result } = await startFakeRpcServer(events);
  expect(events.some((event) => event.type === "launch")).toBe(true);
  expect(result.error).toBe("rpc-server readiness timeout");
  expect(await markerAppears(2_000)).toBe(true);
}

beforeEach(() => {
  savedLauncher = getEngineScopeLauncher();
  tmp = mkdtempSync(join(tmpdir(), "llamactl-rpc-scope-require-"));
  marker = join(tmp, "rpc-ran.marker");
  const devStorage = join(tmp, "ds");
  const binDir = join(devStorage, "bin");
  const runtimeDir = join(devStorage, "ai-models", "local-ai");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(join(devStorage, "logs", "llama.cpp"), { recursive: true });
  writeFileSync(join(binDir, "rpc-server"), `#!/bin/bash\ntouch '${marker}'\nexit 1\n`, {
    mode: 0o755,
  });
  process.env["DEV_STORAGE"] = devStorage;
  process.env["LLAMA_CPP_BIN"] = binDir;
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
  process.env["LLAMA_CPP_LOGS"] = join(devStorage, "logs", "llama.cpp");
  resolved = resolveEnv();
});

afterEach(() => {
  setEngineScopeLauncher(savedLauncher);
  process.env = { ...origEnv };
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("rpcServer engine scope require (#806)", () => {
  test("R1: a required engine scope refuses the direct spawn before launch", async () => {
    installRequiredLauncher();
    const events: RpcServerEvent[] = [];

    const { port, result } = await startFakeRpcServer(events);

    expect(result.ok).toBe(false);
    expect(result.pid).toBeNull();
    expect(result.error).toContain("engine scope required");
    expect(result.error).toContain("refusing direct spawn");
    expect(result.endpoint).toBe(`127.0.0.1:${String(port)}`);
    expect(events.some((event) => event.type === "launch")).toBe(false);
    await sleep(300);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(resolved.LOCAL_AI_RUNTIME_DIR, "rpc-server.pid"))).toBe(false);
  });

  test("R2: a refused start preserves a pre-existing tracking record byte-identically", async () => {
    installRequiredLauncher();
    const pidPath = join(resolved.LOCAL_AI_RUNTIME_DIR, "rpc-server.pid");
    const statePath = join(resolved.LOCAL_AI_RUNTIME_DIR, "rpc-server.state");
    const pidBody = "999999\n";
    const stateBody = '{"pid":999999,"host":"127.0.0.1","port":1}';
    writeFileSync(pidPath, pidBody);
    writeFileSync(statePath, stateBody);
    const events: RpcServerEvent[] = [];

    const { result } = await startFakeRpcServer(events);

    expect(result.ok).toBe(false);
    expect(result.pid).toBeNull();
    expect(result.error).toContain("engine scope required");
    expect(result.error).toContain("refusing direct spawn");
    expect(existsSync(pidPath)).toBe(true);
    expect(existsSync(statePath)).toBe(true);
    expect(readFileSync(pidPath, "utf8")).toBe(pidBody);
    expect(readFileSync(statePath, "utf8")).toBe(stateBody);
    await sleep(300);
    expect(existsSync(marker)).toBe(false);
  });

  test("G1: a non-required engine scope keeps the direct-spawn path", async () => {
    setEngineScopeLauncher(createEngineScopeLauncher({ required: false, platform: () => "linux" }));
    const events: RpcServerEvent[] = [];

    await expectDirectSpawnTimeout(events);
  });

  test("G2: no engine-scope launcher keeps the direct-spawn path", async () => {
    setEngineScopeLauncher(null);
    const events: RpcServerEvent[] = [];

    await expectDirectSpawnTimeout(events);
  });

  test("G3: a missing rpc-server binary keeps precedence over the required-scope refusal", async () => {
    installRequiredLauncher();
    rmSync(join(resolved.LLAMA_CPP_BIN, "rpc-server"));
    const events: RpcServerEvent[] = [];

    const { result } = await startFakeRpcServer(events);

    expect(result.ok).toBe(false);
    expect(result.error?.startsWith("rpc-server binary not found")).toBe(true);
  });
});
