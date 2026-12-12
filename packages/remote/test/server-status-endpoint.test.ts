import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { envForTemp, makeTempRuntime } from "../../core/test/helpers.js";
import { router } from "../src/router.js";
import { parseWorkload, saveWorkload } from "../src/workload/store.js";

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

function manifestYaml(name: string, port: number): string {
  return `
apiVersion: llamactl/v1
kind: ModelRun
metadata:
  name: ${name}
spec:
  node: local
  target:
    kind: rel
    value: acme/model.gguf
  endpoint:
    host: 127.0.0.1
    port: ${String(port)}
`;
}

describe("serverStatus ModelRun endpoint resolution", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let originalEnv: NodeJS.ProcessEnv;
  let workloadsDir = "";

  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [key, value] of Object.entries(envForTemp(temp))) {
      if (value !== undefined) process.env[key] = value;
    }
    workloadsDir = join(temp.runtimeDir, "workloads");
    process.env["LLAMACTL_WORKLOADS_DIR"] = workloadsDir;
    process.env["LLAMA_CPP_HOST"] = "127.0.0.1";
    process.env["LLAMA_CPP_PORT"] = "1";
  });

  afterEach(() => {
    process.env = originalEnv;
    temp.cleanup();
  });

  test("uses the endpoint supplied by the control plane instead of the node default", async () => {
    const squatter = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const defaultPort = squatter.port;
    if (defaultPort === undefined) throw new Error("squatter did not bind a port");
    const desiredPort = await unusedLoopbackPort(defaultPort);
    process.env["LLAMA_CPP_PORT"] = String(defaultPort);

    try {
      const status = await router.createCaller({}).serverStatus({
        workload: "remote-endpoint-run",
        endpoint: { host: "127.0.0.1", port: desiredPort },
      });

      expect(status.state).toBe("down");
      expect(status.endpoint).toBe(`http://127.0.0.1:${String(desiredPort)}`);
      expect(status.foreign).toBe(false);
    } finally {
      await squatter.stop(true);
    }
  });

  test("falls back to the stored ModelRun endpoint when the wire input omits it", async () => {
    const squatter = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const defaultPort = squatter.port;
    if (defaultPort === undefined) throw new Error("squatter did not bind a port");
    const desiredPort = await unusedLoopbackPort(defaultPort);
    process.env["LLAMA_CPP_PORT"] = String(defaultPort);
    saveWorkload(parseWorkload(manifestYaml("stored-endpoint-run", desiredPort)), workloadsDir);

    try {
      const status = await router
        .createCaller({})
        .serverStatus({ workload: "stored-endpoint-run" });

      expect(status.state).toBe("down");
      expect(status.endpoint).toBe(`http://127.0.0.1:${String(desiredPort)}`);
      expect(status.foreign).toBe(false);
    } finally {
      await squatter.stop(true);
    }
  });

  test("keeps probing the node default for a workload without an endpoint", async () => {
    const squatter = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const defaultPort = squatter.port;
    if (defaultPort === undefined) throw new Error("squatter did not bind a port");
    process.env["LLAMA_CPP_PORT"] = String(defaultPort);

    try {
      const status = await router.createCaller({}).serverStatus({ workload: "imperative-run" });

      expect(status.state).toBe("up");
      expect(status.endpoint).toBe(`http://127.0.0.1:${String(defaultPort)}`);
      expect(status.foreign).toBe(true);
    } finally {
      await squatter.stop(true);
    }
  });
});
