// Issue frozename/llamactl#367 — the node-removal follow-up named in #1014.
// Pinned dispatch clients must be evicted when their node leaves the active
// cluster, becomes local, or the context switches clusters, while unreadable
// configs and control-plane-only reads leave the cache untouched.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import type { PinnedFetchFactory } from "../../src/client/links.js";
import type { ClusterNode } from "../../src/index.js";

import {
  __dispatchClientCacheSizeForTests,
  __resetDispatchClientCacheForTests,
  CONTROL_PLANE_ONLY,
  type DispatchTarget,
  getDispatchClient,
  resolveDispatchTarget,
} from "../../src/dispatch/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

const TOKEN = `tok-${"x".repeat(24)}`;

interface FixtureNode {
  name: string;
  endpoint: string;
  kind?: "agent";
  certificateFingerprint?: string;
}

interface KubeconfigFixture {
  raw?: string;
  currentContext?: string;
  homeNodes?: FixtureNode[];
}

function localNode(): FixtureNode {
  return { name: "local", endpoint: "inproc://local" };
}

function agent1Node(): FixtureNode {
  return {
    name: "agent1",
    endpoint: "https://127.0.0.1:9",
    kind: "agent",
    certificateFingerprint: "sha256:aa",
  };
}

function agent2Node(): FixtureNode {
  return {
    name: "agent2",
    endpoint: "https://127.0.0.1:19",
    kind: "agent",
    certificateFingerprint: "sha256:bb",
  };
}

function agent9Node(): FixtureNode {
  return {
    name: "agent9",
    endpoint: "https://127.0.0.1:29",
    kind: "agent",
  };
}

function defaultHomeNodes(): FixtureNode[] {
  return [localNode(), agent1Node(), agent2Node()];
}

function fixtureConfig(fx: KubeconfigFixture): Record<string, unknown> {
  return {
    apiVersion: "llamactl/v1",
    kind: "Config",
    currentContext: fx.currentContext ?? "default",
    contexts: [
      {
        name: "default",
        cluster: "home",
        user: "me",
        defaultNode: "agent1",
      },
      {
        name: "other",
        cluster: "away",
        user: "me",
      },
    ],
    clusters: [
      {
        name: "home",
        nodes: fx.homeNodes ?? defaultHomeNodes(),
      },
      {
        name: "away",
        nodes: [agent9Node()],
      },
    ],
    users: [{ name: "me", token: TOKEN }],
  };
}

const tmpDirs: string[] = [];
let previousConfig: string | undefined;
let testConfigPath: string | undefined;

beforeEach(() => {
  previousConfig = process.env["LLAMACTL_CONFIG"];
  __resetDispatchClientCacheForTests();
});

afterEach(() => {
  if (previousConfig === undefined) Reflect.deleteProperty(process.env, "LLAMACTL_CONFIG");
  else process.env["LLAMACTL_CONFIG"] = previousConfig;
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  testConfigPath = undefined;
  __resetDispatchClientCacheForTests();
});

function writeKubeconfig(fx: KubeconfigFixture = {}): void {
  if (testConfigPath === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "llamactl-dispatch-node-removal-"));
    tmpDirs.push(dir);
    testConfigPath = join(dir, "config");
  }
  writeFileSync(testConfigPath, fx.raw ?? stringify(fixtureConfig(fx)));
  process.env["LLAMACTL_CONFIG"] = testConfigPath;
}

function spyFactory(calls: ClusterNode[]): PinnedFetchFactory {
  return (node: ClusterNode) => {
    calls.push(node);
    return (): Promise<Response> => Promise.resolve(new Response("{}"));
  };
}

function populateCache(
  nodeName: string,
  factory: PinnedFetchFactory,
): ReturnType<typeof getDispatchClient> {
  const target: DispatchTarget = resolveDispatchTarget("env", nodeName, {
    onUnresolvable: "local",
  });
  return getDispatchClient(target, factory);
}

function factoryCallsFor(calls: ClusterNode[], nodeName: string): number {
  return calls.filter((node) => node.name === nodeName).length;
}

describe("dispatch client cache node removal", () => {
  test("a node removed from the kubeconfig has its pinned client evicted on the next resolve (#367)", () => {
    writeKubeconfig();
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    populateCache("agent1", factory);
    populateCache("agent2", factory);
    expect(__dispatchClientCacheSizeForTests()).toBe(2);

    writeKubeconfig({ homeNodes: [localNode(), agent1Node()] });
    resolveDispatchTarget("env", "agent1", { onUnresolvable: "local" });

    expect(__dispatchClientCacheSizeForTests()).toBe(1);
  });

  test("a node whose endpoint moved to inproc://local is evicted (#367)", () => {
    writeKubeconfig();
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    populateCache("agent1", factory);
    populateCache("agent2", factory);
    expect(__dispatchClientCacheSizeForTests()).toBe(2);

    writeKubeconfig({
      homeNodes: [localNode(), agent1Node(), { ...agent2Node(), endpoint: "inproc://local" }],
    });
    resolveDispatchTarget("env", "agent1", { onUnresolvable: "local" });

    expect(__dispatchClientCacheSizeForTests()).toBe(1);
  });

  test("switching currentContext to another cluster evicts the previous cluster's clients (#367)", () => {
    writeKubeconfig();
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    populateCache("agent1", factory);
    populateCache("agent2", factory);
    expect(__dispatchClientCacheSizeForTests()).toBe(2);

    writeKubeconfig({ currentContext: "other" });
    resolveDispatchTarget("env", "agent9", { onUnresolvable: "local" });

    expect(__dispatchClientCacheSizeForTests()).toBe(0);
  });

  test("re-adding a removed node builds a fresh client instead of reusing the retained one (#367)", () => {
    writeKubeconfig();
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    const c1 = populateCache("agent2", factory);
    expect(factoryCallsFor(calls, "agent2")).toBe(1);

    writeKubeconfig({ homeNodes: [localNode(), agent1Node()] });
    resolveDispatchTarget("env", "agent1", { onUnresolvable: "local" });
    writeKubeconfig();
    const target = resolveDispatchTarget("env", "agent2", {
      onUnresolvable: "local",
    });
    const c2 = getDispatchClient(target, factory);

    expect(c2).not.toBe(c1);
    expect(factoryCallsFor(calls, "agent2")).toBe(2);
  });

  test("a node still in the cluster keeps its cached client", () => {
    writeKubeconfig();
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    const c1 = populateCache("agent1", factory);
    populateCache("agent2", factory);
    expect(factoryCallsFor(calls, "agent1")).toBe(1);

    writeKubeconfig({ homeNodes: [localNode(), agent1Node()] });
    const target = resolveDispatchTarget("env", "agent1", {
      onUnresolvable: "local",
    });
    const c2 = getDispatchClient(target, factory);

    expect(c2).toBe(c1);
    expect(factoryCallsFor(calls, "agent1")).toBe(1);
  });

  test("an unreadable kubeconfig does not evict anything", () => {
    writeKubeconfig();
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    populateCache("agent1", factory);
    populateCache("agent2", factory);
    expect(__dispatchClientCacheSizeForTests()).toBe(2);

    writeKubeconfig({ raw: "apiVersion: nope\n" });

    expect(resolveDispatchTarget("env", "agent1", { onUnresolvable: "local" })).toEqual({
      kind: "local",
    });
    expect(__dispatchClientCacheSizeForTests()).toBe(2);
  });

  test("a CONTROL_PLANE_ONLY path does not evict", () => {
    writeKubeconfig();
    const calls: ClusterNode[] = [];
    const factory = spyFactory(calls);
    populateCache("agent1", factory);
    populateCache("agent2", factory);
    expect(__dispatchClientCacheSizeForTests()).toBe(2);

    writeKubeconfig({ homeNodes: [localNode(), agent1Node()] });
    const controlPlanePath = [...CONTROL_PLANE_ONLY][0];
    if (controlPlanePath === undefined) throw new Error("CONTROL_PLANE_ONLY must not be empty");
    resolveDispatchTarget(controlPlanePath, "agent1", {
      onUnresolvable: "local",
    });

    expect(__dispatchClientCacheSizeForTests()).toBe(2);
  });
});
