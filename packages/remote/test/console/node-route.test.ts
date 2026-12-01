// #335 batch 106: direct pins for the console node-route boundary. The raw
// path segment and kubeconfig validation are shared dispatch gates, so these
// tests exercise exact outcomes without booting the console.

import {
  type ClusterNode,
  type Config,
  freshConfig,
  LOCAL_NODE_ENDPOINT,
} from "@llamactl/core/config/schema";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import {
  CONSOLE_NODE_SEGMENT,
  parseConsoleNodePath,
  validateConsoleNode,
} from "../../src/console/node-route.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

const CREDENTIAL_ENV = "LLAMACTL_NODE_ROUTE_TEST_UNSET_TOKEN";
const savedConfigPath = process.env["LLAMACTL_CONFIG"];
const savedCredentialEnv = process.env[CREDENTIAL_ENV];
let tmp = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-node-route-"));
});

afterEach(() => {
  if (savedConfigPath === undefined) Reflect.deleteProperty(process.env, "LLAMACTL_CONFIG");
  else process.env["LLAMACTL_CONFIG"] = savedConfigPath;
  if (savedCredentialEnv === undefined) Reflect.deleteProperty(process.env, CREDENTIAL_ENV);
  else process.env[CREDENTIAL_ENV] = savedCredentialEnv;
  rmSync(tmp, { recursive: true, force: true });
});

function configWithNodes(nodes: readonly ClusterNode[] = []): Config {
  const base = freshConfig();
  return {
    ...base,
    clusters: [
      {
        name: "home",
        nodes: [{ name: "local", endpoint: LOCAL_NODE_ENDPOINT }, ...nodes],
      },
    ],
  };
}

function writeConfig(path: string, cfg: Config): void {
  writeFileSync(path, stringify(cfg));
}

describe("parseConsoleNodePath", () => {
  test("accepts punctuation after an alphanumeric first character and preserves the remainder", () => {
    const node = "Node.1_x-y";
    expect(parseConsoleNodePath(`/api/n/${node}/trpc/serverStatus`)).toEqual({
      endpoint: `/api/n/${node}/trpc`,
      kind: "ok",
      node,
      procPath: "serverStatus",
    });
    expect(CONSOLE_NODE_SEGMENT.test("0")).toBe(true);
  });

  test("pins the 253-character segment boundary", () => {
    const longest = `a${"x".repeat(252)}`;
    const tooLong = `a${"x".repeat(253)}`;

    expect(longest).toHaveLength(253);
    expect(tooLong).toHaveLength(254);
    expect(parseConsoleNodePath(`/api/n/${longest}/trpc/nodeList`)).toEqual({
      endpoint: `/api/n/${longest}/trpc`,
      kind: "ok",
      node: longest,
      procPath: "nodeList",
    });
    expect(parseConsoleNodePath(`/api/n/${tooLong}/trpc/nodeList`)).toEqual({ kind: "bad" });
  });

  test("captures empty, nested, batched and encoded procedure paths verbatim", () => {
    expect(parseConsoleNodePath("/api/n/local/trpc/")).toEqual({
      endpoint: "/api/n/local/trpc",
      kind: "ok",
      node: "local",
      procPath: "",
    });
    expect(parseConsoleNodePath("/api/n/local/trpc/a/b,c%2Fd")).toEqual({
      endpoint: "/api/n/local/trpc",
      kind: "ok",
      node: "local",
      procPath: "a/b,c%2Fd",
    });
  });

  test("returns none rather than bad when the path is not the node-scoped tRPC mount", () => {
    const paths = [
      "/api/trpc/nodeList",
      "/api/n/local",
      "/api/n/local/trpc",
      "/api/n/local/trpcx/nodeList",
      "/api/n/local/other/nodeList",
      "//api/n/local/trpc/nodeList",
    ];

    for (const path of paths) {
      expect(parseConsoleNodePath(path)).toEqual({ kind: "none" });
    }
  });

  test("rejects empty, leading-punctuation, encoded, reserved and non-ascii node segments", () => {
    const segments = [
      "",
      ".hidden",
      "-leading",
      "_leading",
      "lo%2Fcal",
      "lo%2fcal",
      "local%2C",
      "local%",
      "local,",
      "white space",
      "café",
    ];

    for (const segment of segments) {
      expect(parseConsoleNodePath(`/api/n/${segment}/trpc/nodeList`)).toEqual({ kind: "bad" });
    }
  });
});

describe("validateConsoleNode", () => {
  test("accepts explicit and inferred agents without consulting user credentials", () => {
    Reflect.deleteProperty(process.env, CREDENTIAL_ENV);
    const base = configWithNodes([
      { name: "remote", endpoint: "https://agent.example:7843", kind: "agent" },
      { name: "inferred", endpoint: "https://legacy.example:7843" },
    ]);
    const cfg = { ...base, users: [{ name: "me", tokenRef: `env:${CREDENTIAL_ENV}` }] };

    expect(validateConsoleNode("remote", cfg)).toEqual({ node: "remote", ok: true });
    expect(validateConsoleNode("inferred", cfg)).toEqual({ node: "inferred", ok: true });
  });

  test("accepts the in-process sentinel even when the node carries a non-agent kind", () => {
    const cfg = configWithNodes([
      {
        endpoint: LOCAL_NODE_ENDPOINT,
        kind: "rag",
        name: "raglocal",
        rag: {
          endpoint: "postgres://rag.example/knowledge",
          extraArgs: [],
          provider: "pgvector",
        },
      },
    ]);

    expect(validateConsoleNode("raglocal", cfg)).toEqual({ node: "raglocal", ok: true });
  });

  test("rejects gateway, cloud, provider and rag nodes as not dispatchable", () => {
    const cfg = configWithNodes([
      {
        cloud: { baseUrl: "http://gateway.example/v1", provider: "sirius" },
        endpoint: "",
        kind: "gateway",
        name: "gateway",
      },
      {
        cloud: { baseUrl: "https://api.openai.com/v1", provider: "openai" },
        endpoint: "",
        name: "cloud",
      },
      {
        endpoint: "",
        kind: "provider",
        name: "provider",
        provider: { gateway: "gateway", providerName: "openai" },
      },
      {
        endpoint: "",
        kind: "rag",
        name: "ragdb",
        rag: {
          endpoint: "postgres://rag.example/knowledge",
          extraArgs: [],
          provider: "pgvector",
        },
      },
    ]);

    for (const name of ["gateway", "cloud", "provider", "ragdb"]) {
      expect(validateConsoleNode(name, cfg)).toEqual({
        error: "node_not_dispatchable",
        ok: false,
        status: 400,
      });
    }
  });

  test("unknown names never fall back to the context default node", () => {
    expect(validateConsoleNode("ghost", configWithNodes())).toEqual({
      error: "unknown_node",
      ok: false,
      status: 404,
    });
  });

  test("a missing current context is distinct from a context pointing at a missing cluster", () => {
    const cfg = configWithNodes();
    expect(validateConsoleNode("local", { ...cfg, currentContext: "absent" })).toEqual({
      error: "no_current_context",
      ok: false,
      status: 412,
    });

    const context = cfg.contexts[0];
    expect(context).toBeDefined();
    if (context === undefined) return;
    const missingCluster = {
      ...cfg,
      contexts: [{ ...context, cluster: "missing" }],
    };
    expect(validateConsoleNode("local", missingCluster)).toEqual({
      error: "unknown_node",
      ok: false,
      status: 404,
    });
  });

  test("maps a malformed kubeconfig load to kubeconfig_unreadable", () => {
    const path = join(tmp, "config");
    writeFileSync(path, "not: [valid yaml");
    process.env["LLAMACTL_CONFIG"] = path;

    expect(validateConsoleNode("local")).toEqual({
      error: "kubeconfig_unreadable",
      ok: false,
      status: 412,
    });
  });

  test("reloads the kubeconfig on every validation instead of caching it", () => {
    const path = join(tmp, "config");
    process.env["LLAMACTL_CONFIG"] = path;
    writeConfig(
      path,
      configWithNodes([{ name: "remote", endpoint: "https://agent.example:7843", kind: "agent" }]),
    );
    expect(validateConsoleNode("remote")).toEqual({ node: "remote", ok: true });

    writeConfig(path, configWithNodes());
    expect(validateConsoleNode("remote")).toEqual({
      error: "unknown_node",
      ok: false,
      status: 404,
    });

    writeFileSync(path, "not: [valid yaml");
    expect(validateConsoleNode("remote")).toEqual({
      error: "kubeconfig_unreadable",
      ok: false,
      status: 412,
    });
  });
});
