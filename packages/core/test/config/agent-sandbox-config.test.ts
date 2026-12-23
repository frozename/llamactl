import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

import type { SandboxSettings } from "../../src/config/agent-sandbox-config.js";

import {
  type AgentConfig,
  AgentConfigSchema,
  type AgentWorkerRpcCredential,
  bearerTokensReader,
  loadAgentConfig,
  sandboxConfigReader,
  saveAgentConfig,
  workerRpcSettingsReader,
} from "../../src/config/agent-config.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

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
const DATA_PLANE = {
  flavour: "linux-container" as const,
  host: "sandbox.worker.example",
  port: 22,
  user: "cell",
  hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
};
const CONTROL_KEY = {
  issuer: "controller.example",
  keyId: "test-key",
  algorithm: "EdDSA" as const,
  publicKeyFile: "/srv/cell/keys/control.pub",
  clients: [CLIENT.id],
  nodes: ["worker-1"],
};
const ENABLED = {
  enabled: true as const,
  cellRoot: "/srv/cell",
  imageAllowlist: [`registry.example/sandbox@sha256:${"c".repeat(64)}`],
  leaseDatabasePath: "/srv/cell/leases.sqlite",
  execTokenKeyFile: "/srv/cell/keys/exec-token",
  pool: { name: "inference", slots: 4, memGiB: 24, cpuQuotaPct: 400 },
  admission: { hostMemoryReserveGiB: 8, maxLoad1: 4, maxSwapPct: 25, activeLeaseLimit: 4 },
  clients: [CLIENT],
  dataPlane: [DATA_PLANE],
};

const BEARER = { name: "automation", tokenHash: "e".repeat(64), createdAt: "2026-11-29" };
const SERVICE: AgentWorkerRpcCredential = {
  serviceId: "gateway",
  operations: ["negotiate"],
  deployments: [],
  models: [],
  tenants: ["local"],
  credentialScopeId: "local",
  tokenHash: "1".repeat(64),
  tunnelKey: "2".repeat(64),
};
const PEER = { name: "gateway", tokenHash: "3".repeat(64), models: ["models/test"] };

const DISABLED = { enabled: false } as const;
const INVALID = "the sandbox configuration is invalid";
const HASH_REUSE = "a sandbox client token hash is also another credential";
const CONTROL_KEYS = "controlKeys are not supported; remove them to enable the sandbox";

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-agent-sandbox-"));
  configPath = join(dir, "agent.yaml");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function captureStderr(run: () => void): string {
  const original = process.stderr.write.bind(process.stderr);
  let output = "";
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  try {
    run();
  } finally {
    process.stderr.write = original;
  }
  return output;
}

function writeBlock(sandbox: unknown, other: Partial<AgentConfig> = {}): void {
  writeFileSync(configPath, stringifyYaml({ ...CONFIG, ...other, sandbox }));
}

function expectSilentRead(read: () => SandboxSettings, enabled = false): void {
  const stderr = captureStderr(() => {
    if (enabled) expect(read().enabled).toBe(true);
    else expect(read()).toEqual(DISABLED);
  });
  expect(stderr).toBe("");
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(stringValues);
}

function expectWarning(stderr: string, reason: string, config: unknown): void {
  const prefix = `[agent] ${configPath}: `;
  expect(stderr.trimEnd().split("\n")).toHaveLength(1);
  expect(stderr).toBe(`${prefix}ignoring the sandbox block (${reason})\n`);
  const warning = stderr.slice(prefix.length);
  for (const value of stringValues(config)) {
    if (value.startsWith("/") || value.includes("://") || /^[a-f\d]{63,64}$/i.test(value)) {
      expect(warning).not.toContain(value);
    }
  }
}

test("an absent sandbox block preserves the original config shape", () => {
  saveAgentConfig(CONFIG, configPath);
  const config = loadAgentConfig(configPath);
  expect(config).not.toHaveProperty("sandbox");
  expect(config).toEqual(CONFIG);
  expectSilentRead(sandboxConfigReader(configPath));
});

test.each([
  ["explicit opt-out", DISABLED],
  ["no enabled field", { nodeId: "worker-1" }],
  ["fully specified opt-out", { ...ENABLED, enabled: false }],
  ["control keys while disabled", { ...ENABLED, enabled: false, controlKeys: [CONTROL_KEY] }],
  [
    "valid paths without a cell root",
    { workspaceRoot: "/srv/workspaces", podman: { home: "/srv/podman" } },
  ],
])("returns disabled with no warning for %s", (_label, block) => {
  writeBlock(block);
  expectSilentRead(sandboxConfigReader(configPath));
});

test("an enabled block supplies all defaults", () => {
  writeBlock(ENABLED);
  expect(
    captureStderr(() => {
      expect(sandboxConfigReader(configPath)()).toEqual({
        ...ENABLED,
        workspaceRoot: "/srv/cell/workspaces",
        dependencyCacheRoot: "/srv/cell/dependency-cache",
        dependencyRoot: "/srv/cell/dependencies",
        podman: {
          path: "/usr/bin/podman",
          home: "/srv/cell/podman/home",
          configHome: "/srv/cell/podman/config",
          containersConfig: "/srv/cell/podman/containers.conf",
        },
        envAllowlist: [],
        guard: {
          windowS: 60,
          openAtOrAbove: 0.92,
          closedBelow: 0.85,
          preemptAfterS: 120,
          probe: { tokens: 32, url: "http://127.0.0.1:8080" },
        },
        workspaceRetention: { retainS: 86400, minRetainS: 600 },
        clients: [{ ...CLIENT, priorityCap: 0, maintenance: false }],
        controlKeys: [],
        repoAllowlist: [],
      });
    }),
  ).toBe("");
});

test("preserves explicit values and resolves remaining defaults beneath a root path", () => {
  const block = {
    ...ENABLED,
    cellRoot: "/srv/sandbox",
    nodeId: "node-2",
    dependencyRoot: "/srv/dependency-input",
    dependencyFetchControlRoot: `/${"é".repeat(31)}a`,
    podman: { path: "/opt/bin/podman", home: "/srv/sandbox/podman-home" },
    envAllowlist: ["BUILD_FLAG"],
    cgroupParent: "sandbox-pool.slice",
    helperEntry: { executable: "/srv/bin/bun", script: "/srv/bin/helper.ts" },
    registry: {
      default: "https://packages.example/mirror",
      scopes: { "@team": "http://[::1]:12345/registry" },
    },
    guard: { windowS: 45, probe: { url: "http://[::1]:8080" } },
    workspaceRetention: { minRetainS: 0 },
    clients: [{ ...CLIENT, priorityCap: 3, maintenance: true }],
    controlKeys: [],
    dataPlane: [{ ...DATA_PLANE, host: "[2001:db8::1]", port: 65535 }],
    repoAllowlist: ["github.example/team/project", "ssh://git@host/team/other+name"],
  };
  writeBlock(block);
  expect(sandboxConfigReader(configPath)()).toEqual({
    ...block,
    workspaceRoot: "/srv/sandbox/workspaces",
    dependencyCacheRoot: "/srv/sandbox/dependency-cache",
    podman: {
      ...block.podman,
      configHome: "/srv/sandbox/podman/config",
      containersConfig: "/srv/sandbox/podman/containers.conf",
    },
    guard: {
      windowS: 45,
      openAtOrAbove: 0.92,
      closedBelow: 0.85,
      preemptAfterS: 120,
      probe: { ...block.guard.probe, tokens: 32 },
    },
    workspaceRetention: { retainS: 86400, minRetainS: 0 },
  });
});

const invalidBlocks: [string, unknown][] = [
  ["an unknown top-level key", { ...ENABLED, [CLIENT.tokenHash]: true }],
  ["an unknown nested key", { ...ENABLED, podman: { runtime: "/srv/private/runtime" } }],
  ["an inline client token", { ...ENABLED, clients: [{ ...CLIENT, token: "fixture-token" }] }],
  // Kills: pool-strict
  ["an unknown pool key", { ...ENABLED, pool: { ...ENABLED.pool, token: "x" } }],
  // Kills: admission-strict
  ["an unknown admission key", { ...ENABLED, admission: { ...ENABLED.admission, token: "x" } }],
  // Kills: guard-strict
  ["an unknown guard key", { ...ENABLED, guard: { token: "x" } }],
  // Kills: probe-strict
  ["an unknown guard.probe key", { ...ENABLED, guard: { probe: { token: "x" } } }],
  // Kills: workspaceRetention-strict
  ["an unknown workspaceRetention key", { ...ENABLED, workspaceRetention: { token: "x" } }],
  // Kills: registry-strict
  [
    "an unknown registry key",
    { ...ENABLED, registry: { default: "https://registry.example", token: "x" } },
  ],
  // Kills: helperEntry-strict
  [
    "an unknown helperEntry key",
    { ...ENABLED, helperEntry: { executable: "/srv/bin/bun", token: "x" } },
  ],
  // Kills: dataPlane-strict
  ["an unknown dataPlane entry key", { ...ENABLED, dataPlane: [{ ...DATA_PLANE, token: "x" }] }],
  // Kills: controlKeys-strict
  [
    "an unknown controlKeys entry key",
    { ...ENABLED, controlKeys: [{ ...CONTROL_KEY, token: "x" }] },
  ],
  // Kills: clients-strict
  ["an unknown clients entry key", { ...ENABLED, clients: [{ ...CLIENT, token: "x" }] }],
  // Kills: podman-strict
  ["an unknown podman key", { ...ENABLED, podman: { token: "x" } }],
  // Kills: disabled-block-strict
  ["an unknown key while disabled", { ...DISABLED, token: "x" }],
  ["string enabled", { ...ENABLED, enabled: "true" }],
  ["scalar sandbox", true],
  ["array sandbox", [ENABLED]],
  ["null sandbox", null],
  ["relative cellRoot", { ...ENABLED, cellRoot: "srv/cell" }],
  ["a parent segment", { ...ENABLED, cellRoot: "/srv/../cell" }],
  ["a current directory segment", { ...ENABLED, cellRoot: "/srv/./cell" }],
  ["an empty path segment", { ...ENABLED, cellRoot: "/srv//cell" }],
  ["a trailing separator", { ...ENABLED, cellRoot: "/srv/cell/" }],
  ["a NUL in a path", { ...ENABLED, cellRoot: "/srv/ce\0ll" }],
  ["a mount separator in a path", { ...ENABLED, cellRoot: "/srv/cell,extra" }],
  // Kills: colon
  ["a colon in cellRoot", { ...ENABLED, cellRoot: "/srv/cell:rw" }],
  // Kills: colon
  ["a colon in execTokenKeyFile", { ...ENABLED, execTokenKeyFile: "/srv/key:z" }],
  // Kills: filesystem-root-cellRoot
  ["filesystem root as cellRoot", { ...ENABLED, cellRoot: "/" }],
  ["workspace outside cellRoot", { ...ENABLED, workspaceRoot: "/srv/cell-neighbor/ws" }],
  ["workspace equal to cellRoot", { ...ENABLED, workspaceRoot: ENABLED.cellRoot }],
  [
    "cache inside default workspace",
    { ...ENABLED, dependencyCacheRoot: "/srv/cell/workspaces/cache" },
  ],
  [
    "workspace inside the default cache",
    { ...ENABLED, workspaceRoot: "/srv/cell/dependency-cache/ws" },
  ],
  [
    "cache equal to the default dependency root",
    { ...ENABLED, dependencyCacheRoot: "/srv/cell/dependencies" },
  ],
  // Kills: dependencyRoot workspace equality
  [
    "dependencies equal to the default workspace",
    { ...ENABLED, dependencyRoot: "/srv/cell/workspaces" },
  ],
  // Kills: dependencyRoot nested in workspaceRoot
  [
    "dependencies inside the default workspace",
    { ...ENABLED, dependencyRoot: "/srv/cell/workspaces/dependencies" },
  ],
  // Kills: dependencyRoot containing workspaceRoot
  [
    "dependencies containing an explicit workspace",
    {
      ...ENABLED,
      dependencyRoot: "/srv/shared",
      workspaceRoot: "/srv/shared/workspaces",
      cellRoot: "/srv",
    },
  ],
  // Kills: checking only default roots or only enabled paths
  [
    "helper executable equal to an explicit dependency root while disabled",
    {
      ...DISABLED,
      dependencyRoot: "/srv/dependencies",
      helperEntry: { executable: "/srv/dependencies" },
    },
  ],
  // Kills: checking only protected paths inside the roots
  [
    "an exec key path containing the default workspace",
    { ...ENABLED, execTokenKeyFile: "/srv/cell" },
  ],
  ["Podman state outside cellRoot", { ...ENABLED, podman: { configHome: "/srv/config" } }],
  ["image without digest", { ...ENABLED, imageAllowlist: ["registry.example/sandbox:latest"] }],
  ["image with uppercase digest", { ...ENABLED, imageAllowlist: [`img@sha256:${"A".repeat(64)}`] }],
  ["image with leading dash", { ...ENABLED, imageAllowlist: [`-img@sha256:${"a".repeat(64)}`] }],
  ["empty image allowlist", { ...ENABLED, imageAllowlist: [] }],
  [
    "duplicate image",
    { ...ENABLED, imageAllowlist: [...ENABLED.imageAllowlist, ...ENABLED.imageAllowlist] },
  ],
  ["missing exec key", { ...ENABLED, execTokenKeyFile: undefined }],
  ["env key reference", { ...ENABLED, execTokenKeyFile: "env:KEY" }],
  ["keychain reference", { ...ENABLED, execTokenKeyFile: "keychain:service/account" }],
  ["file URI reference", { ...ENABLED, execTokenKeyFile: "file:/srv/exec-token" }],
  ["bad cgroup parent", { ...ENABLED, cgroupParent: "sandbox.service" }],
  ["bad env name", { ...ENABLED, envAllowlist: ["BAD-NAME"] }],
  ["duplicate env name", { ...ENABLED, envAllowlist: ["FLAG", "FLAG"] }],
  ["short client hash", { ...ENABLED, clients: [{ ...CLIENT, tokenHash: "d".repeat(63) }] }],
  ["uppercase client hash", { ...ENABLED, clients: [{ ...CLIENT, tokenHash: "D".repeat(64) }] }],
  [
    "duplicate client ids",
    { ...ENABLED, clients: [CLIENT, { ...CLIENT, tokenHash: "e".repeat(64) }] },
  ],
  ["duplicate client hashes", { ...ENABLED, clients: [CLIENT, { ...CLIENT, id: "other" }] }],
  [
    "registry with userinfo",
    { ...ENABLED, registry: { default: "https://user:password@registry.example" } },
  ],
  [
    "registry with empty userinfo",
    { ...ENABLED, registry: { default: "https://@registry.example" } },
  ],
  [
    "registry with a bare fragment",
    { ...ENABLED, registry: { default: "https://registry.example/#" } },
  ],
  ["remote HTTP registry", { ...ENABLED, registry: { default: "http://registry.example" } }],
  ["nonliteral loopback registry", { ...ENABLED, registry: { default: "http://127.1" } }],
  [
    "registry with an invalid scope",
    {
      ...ENABLED,
      registry: {
        default: "https://registry.example",
        scopes: { [CLIENT.tokenHash]: "https://other.example" },
      },
    },
  ],
  ["remote probe URL", { ...ENABLED, guard: { probe: { url: "http://remote.example:8080" } } }],
  [
    "probe URL with a bare query",
    { ...ENABLED, guard: { probe: { url: "http://127.0.0.1:8080/?" } } },
  ],
  ["overlapping guard bands", { ...ENABLED, guard: { openAtOrAbove: 0.9, closedBelow: 0.9 } }],
  [
    "minimum retention above total",
    { ...ENABLED, workspaceRetention: { retainS: 30, minRetainS: 60 } },
  ],
  [
    "control root longer than 64 bytes",
    { ...ENABLED, dependencyFetchControlRoot: `/${"é".repeat(32)}` },
  ],
  [
    "control key referencing an unknown client",
    { ...ENABLED, controlKeys: [{ ...CONTROL_KEY, clients: ["missing"] }] },
  ],
  ["duplicate issuer and key ID", { ...ENABLED, controlKeys: [CONTROL_KEY, CONTROL_KEY] }],
  [
    "invalid host fingerprint",
    { ...ENABLED, dataPlane: [{ ...DATA_PLANE, hostKeyFingerprint: `SHA256:${"A".repeat(42)}B` }] },
  ],
  [
    "invalid DNS label",
    { ...ENABLED, dataPlane: [{ ...DATA_PLANE, host: "worker.-sandbox.example" }] },
  ],
  ["unbracketed IPv6 host", { ...ENABLED, dataPlane: [{ ...DATA_PLANE, host: "2001:db8::1" }] }],
  ["zero data plane port", { ...ENABLED, dataPlane: [{ ...DATA_PLANE, port: 0 }] }],
  [
    "duplicate data plane flavour",
    { ...ENABLED, dataPlane: [DATA_PLANE, { ...DATA_PLANE, port: 23 }] },
  ],
  ["duplicate repo allowlist entry", { ...ENABLED, repoAllowlist: ["team/repo", "team/repo"] }],
  ["invalid field while disabled", { enabled: false, execTokenKeyFile: "env:KEY" }],
  [
    "explicit path overlap while disabled",
    { workspaceRoot: "/srv/workspaces", dependencyCacheRoot: "/srv/workspaces/cache" },
  ],
];

for (const directory of ["workspaces", "dependency-cache", "dependencies"]) {
  const root = `/srv/cell/${directory}`;
  invalidBlocks.push(
    // Kills: execTokenKeyFile overlapping a sandbox root
    [`an exec key inside ${directory}`, { ...ENABLED, execTokenKeyFile: `${root}/exec-token` }],
    // Kills: leaseDatabasePath overlapping a sandbox root
    [
      `a lease database inside ${directory}`,
      { ...ENABLED, leaseDatabasePath: `${root}/leases.sqlite` },
    ],
    // Kills: checking only the first control key or skipping control key paths
    [
      `a second control key inside ${directory}`,
      {
        ...ENABLED,
        controlKeys: [
          CONTROL_KEY,
          { ...CONTROL_KEY, keyId: "second-key", publicKeyFile: `${root}/control.pub` },
        ],
      },
    ],
    // Kills: helper executable overlapping a sandbox root
    [
      `a helper executable inside ${directory}`,
      { ...ENABLED, helperEntry: { executable: `${root}/bun` } },
    ],
    // Kills: helper script overlapping a sandbox root
    [
      `a helper script inside ${directory}`,
      { ...ENABLED, helperEntry: { executable: "/srv/bin/bun", script: `${root}/helper.ts` } },
    ],
  );
}

test.each(invalidBlocks)("ignores %s with one value-free warning", (_label, block) => {
  writeBlock(block);
  const read = sandboxConfigReader(configPath);
  const stderr = captureStderr(() => {
    expect(read()).toEqual(DISABLED);
    expect(read()).toEqual(DISABLED);
    expect(() => loadAgentConfig(configPath)).not.toThrow();
  });
  expectWarning(stderr, INVALID, block);
});

test("an enabled block with control keys is ignored with one value-free warning", () => {
  const block = { ...ENABLED, controlKeys: [CONTROL_KEY] };
  writeBlock(block);
  const read = sandboxConfigReader(configPath);
  const stderr = captureStderr(() => {
    expect(read()).toEqual(DISABLED);
    expect(read()).toEqual(DISABLED);
  });
  expectWarning(stderr, CONTROL_KEYS, block);
});

const collisions: [string, string, Partial<AgentConfig>][] = [
  ["operator", CONFIG.tokenHash, {}],
  ["named bearer", BEARER.tokenHash, { bearerTokens: [BEARER] }],
  [
    "worker service credential",
    SERVICE.tokenHash,
    { workerRpc: { serviceCredentials: [SERVICE] } },
  ],
  ["worker tunnel key", "2".repeat(64), { workerRpc: { serviceCredentials: [SERVICE] } }],
  ["relay-only credential", "f".repeat(64), { workerRpcRelay: { tokenHashes: ["f".repeat(64)] } }],
  ["peer cold credential", PEER.tokenHash, { managedPeerColdCredentials: [PEER] }],
];

test.each(collisions)("refuses to reuse a %s hash", (_label, tokenHash, other) => {
  const block = { ...ENABLED, clients: [{ ...CLIENT, tokenHash }] };
  writeBlock(block, other);
  const stderr = captureStderr(() => {
    expect(sandboxConfigReader(configPath)()).toEqual(DISABLED);
  });
  expectWarning(stderr, HASH_REUSE, block);
});

test("malformed sibling blocks contribute no hashes or sandbox warnings", () => {
  writeBlock(ENABLED, {
    bearerTokens: [{ ...BEARER, tokenHash: CLIENT.tokenHash, createdAt: null }],
    workerRpc: {
      serviceCredentials: [{ ...SERVICE, tokenHash: CLIENT.tokenHash, operations: null }],
    },
    workerRpcRelay: { tokenHashes: [CLIENT.tokenHash, "invalid"] },
    managedPeerColdCredentials: [{ ...PEER, tokenHash: CLIENT.tokenHash, models: [] }],
  });
  expectSilentRead(sandboxConfigReader(configPath), true);
});

test("an invalid sandbox block leaves existing live readers unchanged", () => {
  const siblings = { bearerTokens: [BEARER], workerRpc: { serviceCredentials: [SERVICE] } };
  saveAgentConfig({ ...CONFIG, ...siblings }, configPath);
  const readBearers = bearerTokensReader(configPath);
  const readWorker = workerRpcSettingsReader(configPath);
  const beforeBearers = readBearers();
  const beforeWorker = readWorker();
  expect(beforeBearers).toEqual([BEARER]);
  expect(beforeWorker?.serviceCredentials).toEqual([SERVICE]);
  writeBlock({ enabled: "true" }, siblings);
  expect(
    captureStderr(() => {
      expect(readBearers()).toEqual(beforeBearers);
      expect(readWorker()).toEqual(beforeWorker);
    }),
  ).toBe("");
});

test("a live reader follows edits, atomic saves, repairs and removal", () => {
  const read = sandboxConfigReader(configPath);
  writeBlock(ENABLED);
  expect(read().enabled).toBe(true);
  writeBlock(DISABLED);
  expect(read()).toEqual(DISABLED);
  saveAgentConfig({ ...CONFIG, sandbox: ENABLED }, configPath);
  expect(read().enabled).toBe(true);

  const badEdit = { ...ENABLED, execTokenKeyFile: "/srv/../key" };
  writeBlock(badEdit);
  const stderr = captureStderr(() => {
    expect(read()).toEqual(DISABLED);
  });
  expectWarning(stderr, INVALID, badEdit);
  expectSilentRead(read);
  writeBlock(ENABLED);
  expect(read().enabled).toBe(true);
  rmSync(configPath);
  expectSilentRead(read);
});

test.each([
  ["malformed YAML", "sandbox: [\n"],
  [
    "invalid live agent config",
    stringifyYaml({ ...CONFIG, tokenHash: "invalid", sandbox: ENABLED }),
  ],
])("returns disabled silently for %s", (_label, contents) => {
  const read = sandboxConfigReader(configPath);
  writeBlock(ENABLED);
  expect(read().enabled).toBe(true);
  writeFileSync(configPath, contents);
  expectSilentRead(read);
});

test("an unrelated re-save preserves the sandbox YAML bytes", () => {
  const source =
    "sandbox:\r\n  # Keep this note and key order\r\n  repoAllowlist: ['team/repo']\r\n  enabled: false  \r\n";
  writeFileSync(configPath, `${stringifyYaml(CONFIG)}${source}`);
  saveAgentConfig({ ...loadAgentConfig(configPath), nodeName: "worker-renamed" }, configPath);
  const saved = readFileSync(configPath, "utf8");
  expect(saved.slice(saved.indexOf("sandbox:"))).toBe(source);
  expect(loadAgentConfig(configPath).nodeName).toBe("worker-renamed");
});

// Kills: preserving sandbox YAML without a final line break
test("an unrelated re-save adds a line break after a bare sandbox key", () => {
  writeFileSync(configPath, `${stringifyYaml(CONFIG)}sandbox:`);
  saveAgentConfig({ ...loadAgentConfig(configPath), nodeName: "worker-renamed" }, configPath);
  const saved = readFileSync(configPath, "utf8");
  expect(saved.slice(saved.indexOf("sandbox:"))).toBe("sandbox:\n");
  expect(loadAgentConfig(configPath)).toEqual({
    ...CONFIG,
    nodeName: "worker-renamed",
    sandbox: null,
  });
});

test("the base schema parses an upgraded file and a base-style save turns sandbox off", () => {
  writeBlock(ENABLED);
  const { sandbox: _sandbox, ...baseAgentShape } = AgentConfigSchema.shape;
  const baseConfig = z.object(baseAgentShape);
  const upgraded: unknown = parseYaml(readFileSync(configPath, "utf8"));
  const parsed = baseConfig.parse(upgraded);
  expect(parsed).toEqual(CONFIG);
  const read = sandboxConfigReader(configPath);
  expect(read().enabled).toBe(true);
  saveAgentConfig(parsed, configPath);
  expect(loadAgentConfig(configPath)).toEqual(CONFIG);
  expect(read()).toEqual(DISABLED);
});

test("sandbox validation has only pure imports and no construction calls", () => {
  const source = readFileSync(
    join(import.meta.dir, "../../src/config/agent-sandbox-config.ts"),
    "utf8",
  );
  const imports = [...source.matchAll(/^import\s.+?\sfrom\s+"([^"]+)"/gms)].map(
    (match) => match[1],
  );
  expect(imports).toContain("zod");
  expect(imports.every((specifier) => specifier === "node:path" || specifier === "zod")).toBe(true);
  expect(source).not.toMatch(
    /child_process|bun:sqlite|node:fs|@cell\/|Bun\.spawn|Database\(|require\(|import\(|^import\s*['"]/m,
  );
});
