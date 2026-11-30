/** #557 — libosmos exposes a narrower route capability surface than the legacy proxy engines. */
import { describe, expect, test } from "bun:test";

import type { ClusterRoute, LocalRoute } from "../../src/workloadRuntime.js";

import {
  checkRouteCapabilities,
  deriveRequestFeatures,
  filterCandidatesByCapabilities,
  LEGACY_PROXY_CAPABILITIES,
} from "../../src/routing/capabilities.js";
import {
  buildRouteCatalog,
  catalogCandidatesFor,
  type RouteAdvertisementV1,
} from "../../src/routing/catalog.js";

function localRoute(over: Partial<LocalRoute> = {}): LocalRoute {
  return {
    workload: "wl-a",
    model: "shared.gguf",
    host: "127.0.0.1",
    port: 8080,
    engine: "llamacpp",
    kind: "ModelRun",
    pid: 4242,
    ...over,
  };
}

function peerRoute(over: Partial<Extract<ClusterRoute, { isPeer: true }>> = {}): ClusterRoute {
  return {
    workload: "peer1:peer.gguf",
    model: "peer.gguf",
    host: "10.0.0.9",
    port: 8443,
    engine: "llamacpp",
    kind: "ModelRun",
    isPeer: true,
    peerEndpoint: "https://10.0.0.9:8443",
    token: "PEER-TOKEN-SECRET",
    certificate: "PEER-CERT-SECRET",
    targetNodeId: "peer1",
    revision: "boot-1",
    ...over,
  };
}

const libosmosLocal = localRoute({
  workload: "libosmos-ds41-ud-iq1m-z13",
  model: "ds41.gguf",
  engine: "libosmos",
  kind: "ModelHost",
  port: 8102,
});

const llamacppLocal = localRoute({
  workload: "llamacpp-ds41-ud-iq1m-hip-z13",
  model: "ds41.gguf",
  engine: "llamacpp",
  kind: "ModelHost",
  port: 8103,
});

function libosmosAdvertisement(): RouteAdvertisementV1 {
  const catalog = buildRouteCatalog({ routes: [libosmosLocal], nodeId: "local", now: 1 });
  return catalog.deployments[0]!;
}

function workloadName(candidate: { advertisement: { deploymentId: string } }): string {
  const deploymentId = candidate.advertisement.deploymentId;
  return deploymentId.slice(deploymentId.lastIndexOf("/") + 1);
}

describe("libosmos route capabilities", () => {
  test("R1: a local libosmos ModelHost advertises only its supported capability surface", () => {
    const catalog = buildRouteCatalog({ routes: [libosmosLocal], nodeId: "local", now: 1 });

    expect(catalog.deployments).toHaveLength(1);
    expect(catalog.deployments[0]!.capabilities).toEqual({
      operations: ["generate"],
      protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      streaming: "sse",
      modalities: ["text"],
      tools: true,
      structuredOutput: false,
      tokenCounting: false,
      cancellation: true,
      sessions: true,
    });
  });

  test("R2: a peer libosmos ModelHost advertises the same capabilities over worker-rpc", () => {
    const catalog = buildRouteCatalog({
      routes: [
        peerRoute({
          workload: "peer1:libosmos-ds41-ud-iq1m-z13",
          model: "ds41.gguf",
          engine: "libosmos",
          kind: "ModelHost",
          port: 8102,
        }),
      ],
      nodeId: "local",
      now: 1,
    });

    expect(catalog.deployments).toHaveLength(1);
    expect(catalog.deployments[0]!.transport).toBe("worker-rpc");
    expect(catalog.deployments[0]!.capabilities).toEqual({
      operations: ["generate"],
      protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      streaming: "sse",
      modalities: ["text"],
      tools: true,
      structuredOutput: false,
      tokenCounting: false,
      cancellation: true,
      sessions: true,
    });
  });

  test("R3: an embed request selects the llamacpp candidate and rejects libosmos", () => {
    const catalog = buildRouteCatalog({
      routes: [libosmosLocal, llamacppLocal],
      nodeId: "local",
      now: 1,
    });
    const features = deriveRequestFeatures({
      operation: "embed",
      ingressProtocol: "openai-chat",
      stream: false,
      nativeBody: { input: "x" },
    });
    const candidates = catalogCandidatesFor(catalog, "ds41.gguf");

    const { eligible, rejected } = filterCandidatesByCapabilities(
      features,
      candidates,
      (candidate) => candidate.advertisement.capabilities,
    );

    expect(eligible.map(workloadName)).toEqual(["llamacpp-ds41-ud-iq1m-hip-z13"]);
    expect(rejected).toHaveLength(1);
    expect(workloadName(rejected[0]!.candidate)).toBe("libosmos-ds41-ud-iq1m-z13");
    expect(rejected[0]!.rejection).toEqual({
      reason: "unsupported-operation",
      operation: "embed",
    });
  });

  test("R4: a count-tokens request is rejected as an unsupported operation", () => {
    const features = deriveRequestFeatures({
      operation: "count-tokens",
      ingressProtocol: "openai-chat",
      stream: false,
      nativeBody: { input: "x" },
    });

    expect(checkRouteCapabilities(features, libosmosAdvertisement().capabilities)).toEqual({
      reason: "unsupported-operation",
      operation: "count-tokens",
    });
  });

  test("R5: image chat content is rejected as an unsupported modality", () => {
    const features = deriveRequestFeatures({
      operation: "generate",
      ingressProtocol: "openai-chat",
      stream: false,
      nativeBody: {
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "data:x" } }],
          },
        ],
      },
    });

    expect(checkRouteCapabilities(features, libosmosAdvertisement().capabilities)).toEqual({
      reason: "unsupported-modality",
      modality: "image",
    });
  });

  test("R6: JSON-object structured output is rejected", () => {
    const features = deriveRequestFeatures({
      operation: "generate",
      ingressProtocol: "openai-chat",
      stream: false,
      nativeBody: { response_format: { type: "json_object" } },
    });

    expect(checkRouteCapabilities(features, libosmosAdvertisement().capabilities)).toEqual({
      reason: "unsupported-structured-output",
    });
  });

  test("G1: streaming generate requests with tools are accepted on every ingress protocol", () => {
    for (const ingressProtocol of [
      "openai-chat",
      "openai-responses",
      "anthropic-messages",
    ] as const) {
      const features = deriveRequestFeatures({
        operation: "generate",
        ingressProtocol,
        stream: true,
        nativeBody: {
          stream: true,
          tools: [{ type: "function", function: { name: "f", parameters: {} } }],
        },
      });

      expect(checkRouteCapabilities(features, libosmosAdvertisement().capabilities)).toBeNull();
    }
  });

  test("G2: a generate request carrying a session id is accepted", () => {
    const features = deriveRequestFeatures({
      operation: "generate",
      ingressProtocol: "openai-chat",
      stream: false,
      nativeBody: { session_id: "s1" },
    });

    expect(checkRouteCapabilities(features, libosmosAdvertisement().capabilities)).toBeNull();
  });

  test("G3: non-libosmos engines keep the legacy proxy capabilities locally and over peers", () => {
    const engines = ["llamacpp", "omlx", "kapitsa", "strata"] as const;
    const routes = engines.flatMap((engine) => [
      localRoute({
        workload: `local-${engine}`,
        model: `${engine}.gguf`,
        engine,
        kind: "ModelHost",
      }),
      peerRoute({
        workload: `peer1:${engine}`,
        model: `${engine}.gguf`,
        engine,
        kind: "ModelHost",
      }),
    ]);

    const catalog = buildRouteCatalog({ routes, nodeId: "local", now: 1 });

    expect(catalog.deployments).toHaveLength(8);
    for (const deployment of catalog.deployments) {
      expect(deployment.capabilities).toEqual(LEGACY_PROXY_CAPABILITIES);
    }
  });

  test("G4: libosmos capabilities do not change candidate ordering or legacy winner marking", () => {
    const catalog = buildRouteCatalog({
      routes: [libosmosLocal, llamacppLocal],
      nodeId: "local",
      now: 1,
    });
    const candidates = catalogCandidatesFor(catalog, "ds41.gguf");

    expect(candidates.map(workloadName)).toEqual([
      "libosmos-ds41-ud-iq1m-z13",
      "llamacpp-ds41-ud-iq1m-hip-z13",
    ]);
    expect(candidates.map((candidate) => candidate.legacyWinner)).toEqual([true, false]);
  });
});
