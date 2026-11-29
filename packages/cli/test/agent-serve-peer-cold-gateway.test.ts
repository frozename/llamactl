import type { Config } from "@llamactl/core/config/schema";

import { saveConfig } from "@llamactl/core/config/kubeconfig";
import { agentConfig, auth, type StartAgentOptions, tls } from "@llamactl/remote";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildServeOptions, parseServeFlags } from "../src/commands/agent.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const model = "fixture/exact-model";
const wiring = {
  dialUrl: undefined,
  dialBearer: undefined,
  tunnelCentralOn: false,
  tunnelCentralBearer: undefined,
};

const gateway = {
  version: 1,
  models: [model],
  peers: [
    { node: "worker-a", credentialRef: "env:FIXTURE_COLD_A" },
    { node: "worker-b", credentialRef: "env:FIXTURE_COLD_B" },
  ],
};

async function withGateway(
  run: (fixture: {
    config: Config;
    agentPath: string;
    save: (config: Config) => void;
    options: (policy: unknown, overrides?: NodeJS.ProcessEnv) => StartAgentOptions;
  }) => void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-peer-cold-cli-"));
  try {
    const [certA, certB] = await Promise.all([
      tls.generateSelfSignedCert({ dir: join(dir, "a"), commonName: "worker-a.invalid" }),
      tls.generateSelfSignedCert({ dir: join(dir, "b"), commonName: "worker-b.invalid" }),
    ]);
    const agentPath = join(dir, "agent.yaml");
    const kubePath = join(dir, "kubeconfig");
    const config: Config = {
      apiVersion: "llamactl/v1",
      kind: "Config",
      currentContext: "fixture",
      contexts: [{ name: "fixture", cluster: "fixture", user: "fixture", defaultNode: "local" }],
      clusters: [
        {
          name: "fixture",
          nodes: [
            { name: "local", endpoint: "inproc://local" },
            {
              name: "worker-a",
              endpoint: "https://worker-a.invalid:7843",
              certificate: certA.certPem,
              certificateFingerprint: certA.fingerprint,
            },
            {
              name: "worker-b",
              endpoint: "https://worker-b.invalid:7843",
              certificate: certB.certPem,
              certificateFingerprint: certB.fingerprint,
            },
          ],
        },
      ],
      users: [{ name: "fixture", token: "fixture-ordinary-snapshot-bearer" }],
    };
    const parsed = parseServeFlags([`--dir=${dir}`]);
    if ("error" in parsed) throw new Error(parsed.error);
    const save = (input: Config): void => {
      saveConfig(input, kubePath);
    };
    save(config);
    run({
      config,
      agentPath,
      save,
      options(policy, overrides = {}) {
        const cfg = {
          apiVersion: "llamactl/v1" as const,
          kind: "AgentConfig" as const,
          nodeName: "gateway",
          bindHost: "127.0.0.1",
          port: 7843,
          certPath: certA.certPath,
          keyPath: certA.keyPath,
          tokenHash: "a".repeat(64),
          fingerprint: certA.fingerprint,
          managedPeerColdGateway: policy,
        };
        agentConfig.saveAgentConfig(cfg, agentPath);
        return buildServeOptions(
          parsed,
          agentConfig.loadAgentConfig(agentPath),
          wiring,
          "gateway",
          {
            LLAMACTL_CONFIG: kubePath,
            FIXTURE_COLD_A: "fixture-dedicated-worker-a",
            FIXTURE_COLD_B: "fixture-dedicated-worker-b",
            ...overrides,
          },
        );
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("agent serve opts in only with the exact declared peers and dedicated secret refs", async () => {
  await withGateway(({ options }) => {
    expect(options(undefined).managedPeerColdGateway).toBeUndefined();
    const actual = options(gateway);
    expect(actual.nodeName).toBe("gateway");
    const cold = actual.managedPeerColdGateway;
    expect(cold?.peers.map((peer) => peer.id)).toEqual(["worker-a", "worker-b"]);
    expect(
      cold?.peers.some((peer) => peer.token !== undefined || peer.tokenRef !== undefined),
    ).toBe(false);
    expect(cold?.peerCold.models).toEqual([model]);
    expect(cold?.peerCold.credentialFor("worker-a")).toBe("fixture-dedicated-worker-a");
    expect(cold?.peerCold.credentialFor("worker-b")).toBe("fixture-dedicated-worker-b");
    expect(cold?.peerCold.credentialFor("never-listed")).toBeUndefined();
    expect(cold?.inventoryCurrent?.()).toBe(true);
  });
});

test("agent serve retains the warm path when a cold peer ref is missing or reuses ordinary credentials", async () => {
  await withGateway(({ options }) => {
    for (const overrides of [
      { FIXTURE_COLD_A: undefined },
      { FIXTURE_COLD_A: "fixture-ordinary-snapshot-bearer" },
      { FIXTURE_COLD_A: "fixture-dedicated-worker-b" },
    ]) {
      const actual = options(gateway, overrides);
      expect(actual.peerSnapshotPoll).toBe(true);
      const cold = actual.managedPeerColdGateway;
      expect(cold?.peerCold.models).toEqual([model]);
      expect(cold?.inventoryCurrent?.()).toBe(false);
      expect(cold?.peerCold.credentialFor("worker-a")).toBeUndefined();
    }
    expect(options({ ...gateway, models: ["fixture/*"] }).managedPeerColdGateway).toBeUndefined();
    expect(
      options({ ...gateway, peers: [{ node: "worker-a", credentialRef: "literal-bearer" }] })
        .managedPeerColdGateway,
    ).toBeUndefined();
  });
});

test("agent serve notices inventory and gateway policy changes without dropping warm snapshot polling", async () => {
  await withGateway(({ config, save, options, agentPath }) => {
    const actual = options(gateway);
    const cold = actual.managedPeerColdGateway;
    expect(cold?.inventoryCurrent?.()).toBe(true);
    const nodes = config.clusters[0]?.nodes ?? [];
    const worker = nodes.find((node) => node.name === "worker-a");
    if (worker === undefined) throw new Error("fixture worker missing");
    for (const changed of [
      nodes.filter((node) => node.name !== worker.name),
      [...nodes, { ...worker, name: "worker-c" }],
      [...nodes, worker],
      nodes.map((node) => (node.name === worker.name ? { ...node, tunnelPreferred: true } : node)),
      nodes.map((node) =>
        node.name === worker.name ? { ...node, endpoint: "https://worker-a.invalid:9443" } : node,
      ),
      nodes.map((node) =>
        node.name === worker.name ? { ...node, certificateFingerprint: undefined } : node,
      ),
      nodes.map((node) =>
        node.name === worker.name
          ? { ...node, certificate: `${node.certificate ?? ""}${node.certificate ?? ""}` }
          : node,
      ),
    ]) {
      save({ ...config, clusters: [{ name: "fixture", nodes: changed }] });
      expect(cold?.inventoryCurrent?.()).toBe(false);
      expect(cold?.peerCold.credentialFor("worker-a")).toBeUndefined();
      expect(actual.peerSnapshotPoll).toBe(true);
    }
    save(config);
    expect(cold?.inventoryCurrent?.()).toBe(true);
    save({ ...config, users: [{ name: "fixture", token: "fixture-dedicated-worker-a" }] });
    expect(cold?.peerCold.credentialFor("worker-a")).toBeUndefined();
    save(config);
    const cfg = agentConfig.loadAgentConfig(agentPath);
    agentConfig.saveAgentConfig(
      {
        ...cfg,
        bearerTokens: [
          {
            name: "fixture-public",
            tokenHash: auth.hashToken("fixture-dedicated-worker-a"),
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
      agentPath,
    );
    expect(cold?.peerCold.credentialFor("worker-a")).toBeUndefined();
    agentConfig.saveAgentConfig(
      { ...cfg, managedPeerColdGateway: { ...gateway, models: ["other"] } },
      agentPath,
    );
    expect(cold?.inventoryCurrent?.()).toBe(false);
    expect(cold?.peerCold.credentialFor("worker-a")).toBeUndefined();
  });
});

test("agent serve requires a scoped owner for counted chat and separately opts in to tools", async () => {
  await withGateway(({ options }) => {
    const countedChat = [{ ownerNodeId: "worker-a", model, functionTools: true as const }];
    const policy = { ...gateway, countedChat };

    const config = options(policy).managedPeerColdGateway;
    expect(config?.inventoryCurrent?.()).toBe(true);
    expect(config?.peerCold.countedChat).toEqual(countedChat);
    expect(options(gateway).managedPeerColdGateway?.peerCold.countedChat).toBeUndefined();

    for (const invalid of [
      [{ ownerNodeId: "missing-owner", model }],
      [{ ownerNodeId: "worker-a", model: "fixture/different-model" }],
      [...countedChat, { ownerNodeId: "worker-b", model }],
      [{ ownerNodeId: "worker-a", model, functionTools: false }],
    ]) {
      expect(options({ ...gateway, countedChat: invalid }).managedPeerColdGateway).toBeUndefined();
    }

    expect(config?.inventoryCurrent?.()).toBe(false);
    expect(config?.peerCold.credentialFor("worker-a")).toBeUndefined();
  });
});
