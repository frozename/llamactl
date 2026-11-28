// RED tests for frozename/llamactl#518: the recommendations CLI prints
// experimental/degraded qualification signals after the other row suffixes.
import type { recommendations } from "@llamactl/core";

import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, describe, expect, test } from "bun:test";

import { runRecommendations } from "../src/commands/recommendations.js";
import { __resetTestSeams, __setTestSeams, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { captureProcessStreams } from "./helpers.js";

describe("#518 recommendations CLI prints qualificationStage", () => {
  function setupRemoteSeam(blocks: recommendations.RecommendationsForProfile[]): void {
    const cfg = configSchema.freshConfig();
    cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
    const mockClient = {
      recommendations: {
        // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the tRPC procedure.
        query: async (_input: string) => blocks,
      },
    } as unknown as NodeClient;
    __setTestSeams({ config: cfg, nodeClient: mockClient });
    setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });
  }

  afterEach(() => {
    __resetTestSeams();
    resetGlobals();
  });

  function makeRow(options: {
    promoted: "env" | "file" | null;
    qualificationStage?: "experimental" | "degraded";
    skipped?: { source: "env" | "file"; rel: string }[];
  }): recommendations.RecommendationRow {
    return {
      target: "best",
      rel: "acme/Foo-GGUF/q4_k_m",
      label: "Foo-Q4_K_M",
      family: "gemma",
      class: "general",
      scope: "best",
      quant: "q4",
      ctx: "32k",
      promoted: options.promoted,
      hf: null,
      ...(options.skipped !== undefined && { skippedExperimental: options.skipped }),
      ...(options.qualificationStage !== undefined && {
        qualificationStage: options.qualificationStage,
      }),
    };
  }

  async function dataLineFor(row: recommendations.RecommendationRow): Promise<string> {
    setupRemoteSeam([{ profile: "mac-mini-16g", rows: [row] }]);
    const { stdout } = await captureProcessStreams(() => runRecommendations([]));
    const line = stdout
      .split("\n")
      .find((candidate) => candidate.includes("model=acme/Foo-GGUF/q4_k_m"));
    expect(line).toBeDefined();
    return line!;
  }

  test("prints an experimental qualification after the model on an unpromoted row", async () => {
    const line = await dataLineFor(makeRow({ promoted: null, qualificationStage: "experimental" }));
    expect(line.endsWith("model=acme/Foo-GGUF/q4_k_m qualification=experimental")).toBe(true);
  });

  test("prints a degraded qualification after promotion and skipped-experimental suffixes", async () => {
    const line = await dataLineFor(
      makeRow({
        promoted: "file",
        qualificationStage: "degraded",
        skipped: [{ source: "env", rel: "exp/X.gguf" }],
      }),
    );
    expect(
      line.endsWith(
        "model=acme/Foo-GGUF/q4_k_m promoted=file skipped-experimental=env:exp/X.gguf qualification=degraded",
      ),
    ).toBe(true);
  });

  test("help documents the qualification suffix", async () => {
    const { stdout } = await captureProcessStreams(() => runRecommendations(["--help"]));
    expect(stdout).toContain("qualification=");
  });

  test("a row without the field keeps the existing promoted-only suffix", async () => {
    const line = await dataLineFor(makeRow({ promoted: "env" }));
    expect(line.endsWith("model=acme/Foo-GGUF/q4_k_m promoted=env")).toBe(true);
    expect(line).not.toContain("qualification=");
  });

  test("a row without the field or a promotion ends at the model", async () => {
    const line = await dataLineFor(makeRow({ promoted: null }));
    expect(line.endsWith("model=acme/Foo-GGUF/q4_k_m")).toBe(true);
    expect(line).not.toContain("qualification=");
  });
});
