import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type AgentConfig,
  AgentConfigSchema,
  bearerTokensReader,
  loadAgentConfig,
  saveAgentConfig,
} from "../../src/config/agent-config.js";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

/**
 * #222: agent.yaml holds a credential hash, so a save must never leave
 * the file readable under the umask mid-write or let a concurrent reader
 * see a half-written file: write a 0600 tmp in the same dir, rename it.
 */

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

const PEER_COLD_BINDING = {
  name: "gateway-1",
  tokenHash: "c".repeat(64),
  models: ["qualified/model.gguf"],
};

describe("managed peer cold credential config", () => {
  test("a normal config save preserves the exact V1 binding", () => {
    const config = AgentConfigSchema.parse({
      ...CONFIG,
      managedPeerColdCredentials: [PEER_COLD_BINDING],
    });
    saveAgentConfig(config, cfgPath);
    expect(loadAgentConfig(cfgPath).managedPeerColdCredentials).toEqual([PEER_COLD_BINDING]);
  });

  test("a normal config save preserves explicitly scoped V2 tool credentials", () => {
    const binding = {
      ...PEER_COLD_BINDING,
      chatModels: PEER_COLD_BINDING.models,
      toolChatModels: PEER_COLD_BINDING.models,
    };
    const config = AgentConfigSchema.parse({ ...CONFIG, managedPeerColdCredentials: [binding] });
    saveAgentConfig(config, cfgPath);
    expect(loadAgentConfig(cfgPath).managedPeerColdCredentials).toEqual([binding]);
  });

  test.each([
    ["plaintext token field", [{ ...PEER_COLD_BINDING, token: "fixture-token" }]],
    ["chat alias outside the permitted models", [{ ...PEER_COLD_BINDING, chatModels: ["other"] }]],
    [
      "tool scope without chat scope",
      [{ ...PEER_COLD_BINDING, toolChatModels: PEER_COLD_BINDING.models }],
    ],
    [
      "duplicate chat scope",
      [{ ...PEER_COLD_BINDING, chatModels: Array(2).fill(PEER_COLD_BINDING.models[0]) }],
    ],
    ["missing credential name", [{ ...PEER_COLD_BINDING, name: "" }]],
    ["invalid digest", [{ ...PEER_COLD_BINDING, tokenHash: "invalid" }]],
    ["empty model scope", [{ ...PEER_COLD_BINDING, models: [] }]],
    ["blank model ID", [{ ...PEER_COLD_BINDING, models: [" "] }]],
    ["wildcard", [{ ...PEER_COLD_BINDING, models: ["qualified/*"] }]],
    ["duplicate model IDs", [{ ...PEER_COLD_BINDING, models: ["model", "model"] }]],
    ["duplicate credential hash", [PEER_COLD_BINDING, { ...PEER_COLD_BINDING, name: "gateway-2" }]],
    [
      "duplicate credential name",
      [PEER_COLD_BINDING, { ...PEER_COLD_BINDING, tokenHash: "d".repeat(64) }],
    ],
  ])("rejects V1 binding config with %s", (_name, bindings) => {
    writeFileSync(cfgPath, JSON.stringify({ ...CONFIG, managedPeerColdCredentials: bindings }));
    expect(() => loadAgentConfig(cfgPath)).toThrow(/managedPeerColdCredentials/);
  });

  test("an invalid peer edit leaves named bearer reads working on a running agent", () => {
    const operator = {
      name: "operator",
      tokenHash: "e".repeat(64),
      createdAt: "2026-11-29T00:00:00Z",
    };
    const runningConfig = { ...CONFIG, bearerTokens: [operator] };
    saveAgentConfig(runningConfig, cfgPath);
    const readBearers = bearerTokensReader(cfgPath);
    expect(readBearers()).toEqual([operator]);
    writeFileSync(
      cfgPath,
      JSON.stringify({ ...runningConfig, managedPeerColdCredentials: [{ models: [] }] }),
    );
    expect(() => loadAgentConfig(cfgPath)).toThrow(/managedPeerColdCredentials/);
    expect(readBearers()).toEqual([operator]);
  });
});

let tmp = "";
let cfgPath = "";

const plantedName = `.agent.yaml.tmp-${String(process.pid)}-planted`;

function stubRandomSuffix(...suffixes: string[]): Mock<() => number> {
  let call = 0;
  return spyOn(Math, "random").mockImplementation(() => {
    const suffix = suffixes[call % suffixes.length]!;
    call += 1;
    return { toString: () => `00${suffix}` } as unknown as number;
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-agent-save-"));
  cfgPath = join(tmp, "agent.yaml");
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("saveAgentConfig", () => {
  test("over an existing 0644 file: new inode, mode 0600, no leftover tmp", () => {
    writeFileSync(cfgPath, "stale\n");
    chmodSync(cfgPath, 0o644);
    const inoBefore = statSync(cfgPath).ino;

    saveAgentConfig(CONFIG, cfgPath);

    const stat = statSync(cfgPath);
    expect(stat.ino).not.toBe(inoBefore);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(readdirSync(tmp).sort()).toEqual(["agent.yaml"]);
  });

  test("a fresh save creates the file at 0600 and round-trips", () => {
    saveAgentConfig(CONFIG, cfgPath);

    expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    expect(loadAgentConfig(cfgPath)).toEqual(CONFIG);
  });

  test("a failed write leaves the target untouched and no tmp behind", () => {
    saveAgentConfig(CONFIG, cfgPath);
    const before = readFileSync(cfgPath);
    const inoBefore = statSync(cfgPath).ino;
    chmodSync(tmp, 0o500);
    try {
      expect(() => {
        saveAgentConfig({ ...CONFIG, tokenHash: "c".repeat(64) }, cfgPath);
      }).toThrow();
    } finally {
      chmodSync(tmp, 0o700);
    }

    expect(readFileSync(cfgPath)).toEqual(before);
    expect(statSync(cfgPath).ino).toBe(inoBefore);
    expect(readdirSync(tmp).sort()).toEqual(["agent.yaml"]);
  });

  test("a regular file planted at the first temp path survives; the save retries", () => {
    const planted = join(tmp, plantedName);
    writeFileSync(planted, "planted content\n");
    const spy = stubRandomSuffix("planted", "second");
    try {
      saveAgentConfig(CONFIG, cfgPath);
    } finally {
      spy.mockRestore();
    }

    expect(existsSync(planted)).toBe(true);
    expect(readFileSync(planted, "utf8")).toBe("planted content\n");
    expect(loadAgentConfig(cfgPath)).toEqual(CONFIG);
    expect(readdirSync(tmp).sort()).toEqual([plantedName, "agent.yaml"]);
  });

  test("a symlink planted at the first temp path: link and target survive; the save retries", () => {
    const victim = join(tmp, "victim.txt");
    writeFileSync(victim, "victim content\n");
    const planted = join(tmp, plantedName);
    symlinkSync(victim, planted);
    const spy = stubRandomSuffix("planted", "second");
    try {
      saveAgentConfig(CONFIG, cfgPath);
    } finally {
      spy.mockRestore();
    }

    expect(readFileSync(victim, "utf8")).toBe("victim content\n");
    expect(lstatSync(planted).isSymbolicLink()).toBe(true);
    expect(readFileSync(planted, "utf8")).toBe("victim content\n");
    expect(loadAgentConfig(cfgPath)).toEqual(CONFIG);
    expect(readdirSync(tmp).sort()).toEqual([plantedName, "agent.yaml", "victim.txt"]);
  });

  test("every temp path collides: a clear error, agent.yaml and the planted entry untouched", () => {
    saveAgentConfig(CONFIG, cfgPath);
    const before = readFileSync(cfgPath, "utf8");
    const inoBefore = statSync(cfgPath).ino;
    const planted = join(tmp, plantedName);
    writeFileSync(planted, "planted content\n");
    const spy = stubRandomSuffix("planted");
    try {
      expect(() => {
        saveAgentConfig({ ...CONFIG, tokenHash: "c".repeat(64) }, cfgPath);
      }).toThrow(/collided/);
    } finally {
      spy.mockRestore();
    }

    expect(readFileSync(planted, "utf8")).toBe("planted content\n");
    expect(readFileSync(cfgPath, "utf8")).toBe(before);
    expect(statSync(cfgPath).ino).toBe(inoBefore);
    expect(readdirSync(tmp).sort()).toEqual([plantedName, "agent.yaml"]);
  });
});
