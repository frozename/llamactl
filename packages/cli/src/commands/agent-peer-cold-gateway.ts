import type { PeerNode } from "@llamactl/core/config/peers";
import type { ClusterNode, User } from "@llamactl/core/config/schema";

import {
  currentContext,
  defaultConfigPath,
  loadConfig,
  resolveToken,
} from "@llamactl/core/config/kubeconfig";
import {
  LOCAL_NODE_ENDPOINT,
  LOCAL_NODE_NAME,
  resolveNodeKind,
} from "@llamactl/core/config/schema";
import { resolveSecret } from "@llamactl/core/config/secret";
import { agentConfig, auth, type StartAgentOptions, tls } from "@llamactl/remote";
import { X509Certificate } from "node:crypto";

type GatewayConfig = agentConfig.PeerColdGatewayConfig;
type GatewayOptions = Pick<StartAgentOptions, "nodeName" | "managedPeerColdGateway">;
type GatewayInventory = { peers: PeerNode[]; identity: string; user: User | undefined };

function directPeer(node: ClusterNode): PeerNode {
  const url = URL.parse(node.endpoint);
  if (
    url?.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    node.tunnelPreferred === true ||
    !node.certificate ||
    !node.certificateFingerprint
  ) {
    throw new Error("a peer has no direct pinned HTTPS endpoint");
  }
  const cert = new X509Certificate(node.certificate);
  if (
    node.certificate.replaceAll(/\s/g, "") !== cert.toString().replaceAll(/\s/g, "") ||
    !tls.fingerprintsEqual(tls.computeFingerprint(node.certificate), node.certificateFingerprint)
  ) {
    throw new Error("a peer has an invalid TLS pin");
  }
  return {
    id: node.name,
    endpoint: node.endpoint,
    certificate: node.certificate,
    fingerprint: node.certificateFingerprint,
    ...(node.tlsServerName === undefined ? {} : { tlsServerName: node.tlsServerName }),
  };
}

function remoteAgents(nodes: readonly ClusterNode[], localNodeName: string): ClusterNode[] {
  if (new Set(nodes.map(({ name }) => name)).size !== nodes.length) {
    throw new Error("the active cluster repeats a node name");
  }
  return nodes.filter((node) => {
    if (resolveNodeKind(node) !== "agent" || node.name === localNodeName) return false;
    if (node.name === LOCAL_NODE_NAME && node.endpoint === LOCAL_NODE_ENDPOINT) return false;
    if (node.name === LOCAL_NODE_NAME || node.endpoint === LOCAL_NODE_ENDPOINT) {
      throw new Error("the active cluster uses a conflicting local agent identity");
    }
    return true;
  });
}

function readInventory(
  path: string,
  localNodeName: string,
  policy: GatewayConfig,
): GatewayInventory {
  const config = loadConfig(path, { requireFile: true });
  const context = currentContext(config);
  const clusters = config.clusters.filter(({ name }) => name === context.cluster);
  const users = config.users.filter(({ name }) => name === context.user);
  const cluster = clusters[0];
  if (
    config.contexts.filter(({ name }) => name === config.currentContext).length !== 1 ||
    clusters.length !== 1 ||
    cluster === undefined ||
    users.length > 1
  )
    throw new Error("the current kubeconfig context is ambiguous");
  const peers = remoteAgents(cluster.nodes, localNodeName)
    .map(directPeer)
    .sort((a, b) => a.id.localeCompare(b.id));
  const declared = new Set(policy.peers.map(({ node }) => node));
  if (
    peers.length !== declared.size ||
    !peers.every(({ id }) => declared.has(id)) ||
    new Set(peers.map(({ endpoint }) => new URL(endpoint).origin)).size !== peers.length ||
    new Set(peers.map(({ fingerprint }) => fingerprint)).size !== peers.length
  ) {
    throw new Error("the declared peer list does not match the complete active agent inventory");
  }
  return {
    peers,
    identity: JSON.stringify([context.name, context.cluster, context.user, peers]),
    user: users[0],
  };
}

function ordinaryCredential(
  inventory: GatewayInventory,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return inventory.user === undefined ? undefined : resolveToken(inventory.user, env);
}

function dedicatedCredentials(
  policy: GatewayConfig,
  inventory: GatewayInventory,
  isGatewayBearer: (token: string) => boolean,
  env: NodeJS.ProcessEnv,
): ReadonlyMap<string, string> {
  const ordinary = ordinaryCredential(inventory, env);
  const credentials = new Map<string, string>();
  const seen = new Set<string>();
  for (const { node, credentialRef } of policy.peers) {
    const token = resolveSecret(credentialRef, env);
    if (
      !/^[a-zA-Z0-9._~+/-]+=*$/.test(token) ||
      token === ordinary ||
      isGatewayBearer(token) ||
      seen.has(token)
    )
      throw new Error("a peer cold credential is invalid or reused");
    credentials.set(node, token);
    seen.add(token);
  }
  return credentials;
}

export function buildPeerColdGatewayOptions(
  cfg: agentConfig.AgentConfig,
  agentPath: string,
  noAuth: boolean | undefined,
  env: NodeJS.ProcessEnv,
): GatewayOptions {
  if (cfg.managedPeerColdGateway === undefined) return {};
  const parsed = agentConfig.PeerColdGatewayConfigSchema.safeParse(cfg.managedPeerColdGateway);
  if (!parsed.success || cfg.nodeName === undefined || noAuth === true) {
    process.stderr.write(
      "[agent] ignoring managedPeerColdGateway: invalid policy or missing authenticated node identity\n",
    );
    return {};
  }
  const policy = parsed.data;
  const nodeName = cfg.nodeName;
  const path = defaultConfigPath(env);
  const readPolicy = agentConfig.peerColdGatewayConfigReader(agentPath, nodeName);
  const policySignature = JSON.stringify(policy);
  const gatewayBearers = agentConfig.bearerTokensReader(agentPath);
  const isGatewayBearer = (token: string): boolean => {
    const hash = auth.hashToken(token);
    return (
      hash === cfg.tokenHash || (gatewayBearers() ?? []).some((entry) => entry.tokenHash === hash)
    );
  };
  const capture = (): GatewayInventory | undefined => {
    try {
      return readInventory(path, nodeName, policy);
    } catch {
      return undefined;
    }
  };
  const inventory = capture();
  let credentials: ReadonlyMap<string, string> | undefined;
  try {
    if (inventory !== undefined)
      credentials = dedicatedCredentials(policy, inventory, isGatewayBearer, env);
  } catch {
    // Do not include resolver or validation errors, which may contain config values.
  }
  if (credentials === undefined) {
    process.stderr.write(
      "[agent] managedPeerColdGateway unavailable: peer inventory or dedicated credentials could not be verified\n",
    );
  }
  const currentInventory = (): GatewayInventory | undefined => {
    if (
      credentials === undefined ||
      defaultConfigPath(env) !== path ||
      JSON.stringify(readPolicy()) !== policySignature
    )
      return undefined;
    const current = capture();
    return current?.identity === inventory?.identity ? current : undefined;
  };
  const refs = new Map(policy.peers.map(({ node, credentialRef }) => [node, credentialRef]));
  return {
    nodeName,
    managedPeerColdGateway: {
      peers: inventory?.peers ?? [],
      inventoryCurrent: () => currentInventory() !== undefined,
      peerCold: {
        models: policy.models,
        ...(policy.countedChat === undefined
          ? {}
          : {
              countedChat: policy.countedChat.map(({ ownerNodeId, model, functionTools }) => ({
                ownerNodeId,
                model,
                ...(functionTools === undefined ? {} : { functionTools }),
              })),
            }),
        credentialFor(ownerNodeId): string | undefined {
          const ref = refs.get(ownerNodeId);
          const expected = credentials?.get(ownerNodeId);
          const current = currentInventory();
          if (expected === undefined || ref === undefined || current === undefined)
            return undefined;
          try {
            return resolveSecret(ref, env) === expected &&
              ordinaryCredential(current, env) !== expected &&
              !isGatewayBearer(expected)
              ? expected
              : undefined;
          } catch {
            return undefined;
          }
        },
      },
    },
  };
}
