import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import {
  type AgentConfig,
  sandboxBlockReader,
  sandboxConfigReader,
} from "../../src/config/agent-config.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

const CONFIG: AgentConfig = {
  apiVersion: "llamactl/v1",
  kind: "AgentConfig",
  nodeName: "worker-1",
  bindHost: "127.0.0.1",
  port: 7843,
  certPath: "/etc/llamactl/agent.crt",
  keyPath: "/etc/llamactl/agent.key",
  tokenHash: "a".repeat(64),
  fingerprint: `sha256:${"b".repeat(64)}`,
};
const CLIENT = { id: "ci", tokenHash: "d".repeat(64) };
const ENABLED = {
  enabled: true,
  cellRoot: "/srv/cell",
  imageAllowlist: [`registry.example/sandbox@sha256:${"c".repeat(64)}`],
  leaseDatabasePath: "/srv/cell/leases.sqlite",
  execTokenKeyFile: "/srv/cell/keys/exec-token",
  pool: { name: "inference", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
  admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
  clients: [CLIENT],
  dataPlane: [
    {
      flavour: "linux-container",
      host: "sandbox.worker.example",
      port: 22,
      user: "cell",
      hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    },
  ],
};

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-sandbox-block-"));
  configPath = join(dir, "agent.yaml");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function quietly<T>(run: () => T): { value: T; stderr: string } {
  const original = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  try {
    return { value: run(), stderr };
  } finally {
    process.stderr.write = original;
  }
}

function write(contents: unknown): void {
  writeFileSync(configPath, typeof contents === "string" ? contents : stringifyYaml(contents));
}

test("a valid block reads the same as the settings reader", () => {
  write({ ...CONFIG, sandbox: ENABLED });
  const block = sandboxBlockReader(configPath)();
  expect(block).toMatchObject({ enabled: true, clients: [{ id: "ci" }] });
  expect(block).toEqual(sandboxConfigReader(configPath)());
});

test.each([
  ["an explicit opt-out", { enabled: false }],
  ["a block without an enabled field", { nodeId: "worker-1" }],
  ["a disabled block that keeps its clients", { ...ENABLED, enabled: false }],
])("%s reads as disabled", (_label, sandbox) => {
  write({ ...CONFIG, sandbox });
  expect(sandboxBlockReader(configPath)()).toEqual({ enabled: false });
});

// Kills: a typo in agent.yaml reading the same as `enabled: false`, so it ends every lease.
test.each([
  ["malformed YAML", "sandbox: [\n"],
  ["an invalid sibling block", stringifyYaml({ ...CONFIG, tokenHash: "x", sandbox: ENABLED })],
  ["a file without a sandbox block", stringifyYaml(CONFIG)],
])("%s yields no block while the settings reader reports disabled", (_label, contents) => {
  write(contents);
  expect(sandboxBlockReader(configPath)()).toBeUndefined();
  expect(sandboxConfigReader(configPath)()).toEqual({ enabled: false });
});

test("a missing file yields no block", () => {
  expect(sandboxBlockReader(join(dir, "absent.yaml"))()).toBeUndefined();
});

test.each([
  ["an invalid sandbox block", { ...ENABLED, execTokenKeyFile: "/srv/../key" }],
  [
    "a client hash that is also the operator hash",
    { ...ENABLED, clients: [{ id: "ci", tokenHash: CONFIG.tokenHash }] },
  ],
])("%s yields no block and warns once", (_label, sandbox) => {
  write({ ...CONFIG, sandbox });
  const read = sandboxBlockReader(configPath);
  const { value, stderr } = quietly(() => [read(), read()]);
  expect(value).toEqual([undefined, undefined]);
  expect(stderr.trimEnd().split("\n")).toHaveLength(1);
  expect(stderr).toStartWith(`[agent] ${configPath}: ignoring the sandbox block (`);
});

test("a live block reader follows a repair and a later disable", () => {
  const read = sandboxBlockReader(configPath);
  write("sandbox: [\n");
  expect(read()).toBeUndefined();
  write({ ...CONFIG, sandbox: ENABLED });
  expect(read()).toMatchObject({ enabled: true });
  write({ ...CONFIG, sandbox: { ...ENABLED, enabled: false } });
  expect(read()).toEqual({ enabled: false });
});
