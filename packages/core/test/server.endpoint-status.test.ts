import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { ResolvedEnv } from "../src/types.js";

import { resolveEnv } from "../src/env.js";
import { serverStatus } from "../src/server.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const KEY = { name: "endpoint-status" };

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
