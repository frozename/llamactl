// #335 batch 101: direct-mode refusal pins for `llamactl agent cli doctor`.
// Fixtures write JSON documents because JSON is valid YAML for loadConfig;
// every case is hermetic and stops before any real CLI subscription is used.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runAgent } from "../src/commands/agent.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import {
  captureProcessStreams,
  parseJsonRecord,
  requireArrayField,
  requireRecord,
} from "./helpers.js";

const CONFIG_ENV = "LLAMACTL_CONFIG";
const MISSING_COMMAND = "this-binary-does-not-exist-cli-doctor-refusals";

let root = "";
let configPath = "";
let savedConfig: string | undefined;

type JsonObject = Record<string, unknown>;

function agentNode(name: string, binding?: string): JsonObject {
  return {
    name,
    endpoint: `https://${name}.lan:7843`,
    kind: "agent",
    ...(binding === undefined
      ? {}
      : {
          cli: [
            {
              name: binding,
              preset: "custom",
              command: MISSING_COMMAND,
              args: ["-p", "{{prompt}}"],
            },
          ],
        }),
  };
}

function gatewayNode(name: string): JsonObject {
  return {
    name,
    kind: "gateway",
    cloud: {
      provider: "openai-compatible",
      baseUrl: "http://gateway.lan/v1",
    },
  };
}

function validConfig(nodes: JsonObject[]): JsonObject {
  return {
    apiVersion: "llamactl/v1",
    kind: "Config",
    currentContext: "default",
    contexts: [{ name: "default", cluster: "home", user: "me" }],
    clusters: [{ name: "home", nodes }],
    users: [{ name: "me", token: "t" }],
  };
}

function writeConfig(config: JsonObject): void {
  writeFileSync(configPath, JSON.stringify(config), "utf8");
}

function writeValidConfig(nodes: JsonObject[]): void {
  writeConfig(validConfig(nodes));
}

async function captureDoctor(args: string[]): Promise<{
  result: number;
  stdout: string;
  stderr: string;
}> {
  return await captureProcessStreams(async () => {
    try {
      return await runAgent(["cli", "doctor", ...args]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`uncaught error: ${message}\n`);
      return -1;
    }
  });
}

function expectSingleProbeAgent(stdout: string, agent: string, binding: string): void {
  const parsed = parseJsonRecord(stdout.trim());
  const results = requireArrayField(parsed, "results");
  expect(results).toHaveLength(1);
  const first = requireRecord(results[0]);
  expect(first["agent"]).toBe(agent);
  expect(first["binding"]).toBe(binding);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-cli-doctor-refusals-"));
  configPath = join(root, "config");
  savedConfig = process.env[CONFIG_ENV];
  process.env[CONFIG_ENV] = configPath;
});

afterEach(() => {
  if (savedConfig === undefined) {
    Reflect.deleteProperty(process.env, CONFIG_ENV);
  } else {
    process.env[CONFIG_ENV] = savedConfig;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("agent cli doctor argv refusals", () => {
  test("unknown dash flag is a usage refusal (kills: dropping the unknown-flag branch)", async () => {
    writeValidConfig([agentNode("mac-mini")]);
    const { result, stdout, stderr } = await captureDoctor(["--bogus"]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Unknown flag: --bogus\n");
    expect(stderr).toContain("Usage: llamactl agent cli");
  });

  test("stray positional is a usage refusal (kills: treating non-dash argv as a node name)", async () => {
    writeValidConfig([agentNode("mac-mini")]);
    const { result, stdout, stderr } = await captureDoctor(["mac-mini"]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Unknown flag: mac-mini\n");
    expect(stderr).toContain("Usage: llamactl agent cli");
  });

  test("space-separated --node selects exactly one agent (kills: dropping the long --node branch)", async () => {
    writeValidConfig([agentNode("mac-mini", "binding-a"), agentNode("laptop", "binding-b")]);
    const { result, stdout, stderr } = await captureDoctor(["--node", "mac-mini", "--json"]);
    expect(result).toBe(2);
    expect(stderr).toBe("");
    expectSingleProbeAgent(stdout, "mac-mini", "binding-a");
  });

  test("-n selects exactly one agent (kills: dropping the short -n alias)", async () => {
    writeValidConfig([agentNode("mac-mini", "binding-a"), agentNode("laptop", "binding-b")]);
    const { result, stdout, stderr } = await captureDoctor(["-n", "laptop", "--json"]);
    expect(result).toBe(2);
    expect(stderr).toBe("");
    expectSingleProbeAgent(stdout, "laptop", "binding-b");
  });
});

describe("agent cli doctor node-filter refusals", () => {
  test("partial node name is refused (kills: widening exact equality or dropping the filter)", async () => {
    writeValidConfig([agentNode("mac-mini")]);
    const { result, stdout, stderr } = await captureDoctor(["--node=mini"]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("agent cli doctor: no agent nodes match --node=mini\n");
  });

  test("matching non-agent node is refused (kills: dropping the resolveNodeKind agent predicate)", async () => {
    writeValidConfig([gatewayNode("edge")]);
    const { result, stdout, stderr } = await captureDoctor(["--node=edge"]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("agent cli doctor: no agent nodes match --node=edge\n");
  });

  test("agentless cluster is refused without a filter suffix (kills: dropping the no-match guard)", async () => {
    writeValidConfig([gatewayNode("edge")]);
    const { result, stdout, stderr } = await captureDoctor([]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("agent cli doctor: no agent nodes match\n");
  });
});

describe("agent cli doctor kubeconfig refusals", () => {
  test("missing current context is refused (kills: falling back to the first context)", async () => {
    writeConfig({
      ...validConfig([]),
      contexts: [{ name: "other", cluster: "home", user: "me" }],
    });
    const { result, stdout, stderr } = await captureDoctor([]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("agent cli doctor: no current context\n");
  });

  test("missing current cluster is refused (kills: falling back to the first cluster)", async () => {
    writeConfig({
      ...validConfig([]),
      clusters: [{ name: "other", nodes: [agentNode("mac-mini")] }],
    });
    const { result, stdout, stderr } = await captureDoctor([]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("agent cli doctor: cluster 'home' not found\n");
  });

  test("malformed kubeconfig is a clean refusal (kills: removing the loadConfig error boundary)", async () => {
    writeFileSync(configPath, "currentContext: 42\n", "utf8");
    const { result, stdout, stderr } = await captureDoctor([]);
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr.startsWith("agent cli doctor: ")).toBe(true);
    expect(stderr).not.toContain("Usage: llamactl agent cli");
  });
});
