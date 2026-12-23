import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { PidIdentityDeps } from "../src/pidIdentity.js";
import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { mkdirSync, writeFileSync } from "../src/safe-fs.js";
import { serverStatus } from "../src/server.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const KEY = { name: "endpoint-status" };
const OTHER_KEY = { name: "endpoint-status-other" };
const LIVE_IDENTITY: PidIdentityDeps = {
  probe: () => undefined,
  processStartMs: () => Date.now() - 60_000,
};

async function unusedLoopbackPort(excluding: number): Promise<number> {
  for (;;) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const port = server.port;
    await server.stop(true);
    if (port !== undefined && port !== excluding) return port;
  }
}

describe("serverStatus workload endpoint override", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let resolved: ResolvedEnv;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [key, value] of Object.entries(envForTemp(temp))) {
      if (value !== undefined) process.env[key] = value;
    }
    process.env["LLAMA_CPP_HOST"] = "127.0.0.1";
    process.env["LLAMA_CPP_PORT"] = "1";
  });

  afterEach(() => {
    process.env = originalEnv;
    temp.cleanup();
  });

  test("probes the supplied endpoint instead of a foreign listener on the default port", async () => {
    const squatter = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const defaultPort = squatter.port;
    if (defaultPort === undefined) throw new Error("squatter did not bind a port");
    const desiredPort = await unusedLoopbackPort(defaultPort);
    process.env["LLAMA_CPP_PORT"] = String(defaultPort);
    resolved = resolveEnv();

    try {
      const status = await serverStatus(KEY, resolved, undefined, {
        host: "127.0.0.1",
        port: desiredPort,
      });

      expect(status.state).toBe("down");
      expect(status.endpoint).toBe(`http://127.0.0.1:${String(desiredPort)}`);
      expect(status.foreign).toBe(false);
      expect(status.health.reachable).toBe(false);
    } finally {
      await squatter.stop(true);
    }
  });

  test("still reports a foreign listener when it holds the supplied endpoint", async () => {
    const squatter = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const desiredPort = squatter.port;
    if (desiredPort === undefined) throw new Error("squatter did not bind a port");
    process.env["LLAMA_CPP_PORT"] = "1";
    resolved = resolveEnv();

    try {
      const status = await serverStatus(KEY, resolved, undefined, {
        host: "127.0.0.1",
        port: desiredPort,
      });

      expect(status.state).toBe("up");
      expect(status.endpoint).toBe(`http://127.0.0.1:${String(desiredPort)}`);
      expect(status.foreign).toBe(true);
      expect(status.health.reachable).toBe(true);
    } finally {
      await squatter.stop(true);
    }
  });

  test("does not adopt another workload's recorded server that holds the supplied endpoint", async () => {
    const holder = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const heldPort = holder.port;
    if (heldPort === undefined) throw new Error("holder did not bind a port");
    process.env["LLAMA_CPP_PORT"] = "1";
    resolved = resolveEnv();
    const otherDir = join(temp.runtimeDir, "workloads", OTHER_KEY.name);
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, "llama-server.pid"), `${String(process.pid)}\n`);
    writeFileSync(
      join(otherDir, "llama-server.state"),
      JSON.stringify({
        rel: "acme/model.gguf",
        extraArgs: [],
        host: "127.0.0.1",
        port: String(heldPort),
        binary: "/opt/bin/llama-server",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        tunedProfile: null,
      }),
    );

    try {
      const other = await serverStatus(OTHER_KEY, resolved, LIVE_IDENTITY);
      expect(other.pid).toBe(process.pid);
      expect(other.rel).toBe("acme/model.gguf");
      expect(other.foreign).toBe(false);

      const status = await serverStatus(KEY, resolved, LIVE_IDENTITY, {
        host: "127.0.0.1",
        port: heldPort,
      });

      expect(status.state).toBe("up");
      expect(status.endpoint).toBe(`http://127.0.0.1:${String(heldPort)}`);
      expect(status.pid).toBeNull();
      expect(status.rel).toBeNull();
      expect(status.port).toBeNull();
      expect(status.foreign).toBe(true);
    } finally {
      await holder.stop(true);
    }
  });

  test("keeps the default endpoint behavior when no override is supplied", async () => {
    const squatter = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const defaultPort = squatter.port;
    if (defaultPort === undefined) throw new Error("squatter did not bind a port");
    process.env["LLAMA_CPP_PORT"] = String(defaultPort);
    resolved = resolveEnv();

    try {
      const status = await serverStatus(KEY, resolved);

      expect(status.state).toBe("up");
      expect(status.endpoint).toBe(`http://127.0.0.1:${String(defaultPort)}`);
      expect(status.foreign).toBe(true);
    } finally {
      await squatter.stop(true);
    }
  });
});
