// Part of frozename/llamactl#518: audit-fleet flags experimental and degraded rels
/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-empty-function -- Test doubles implement async tool/logger interfaces with synchronous fixtures. */
import { describe, expect, test } from "bun:test";

import {
  type RunbookResult,
  type RunbookToolClient,
  runRunbook,
  type ToolCallInput,
} from "../src/index.js";
import { auditFleet } from "../src/runbooks/audit-fleet.js";

function makeClient(responses: Record<string, unknown>): {
  client: RunbookToolClient;
  calls: string[];
} {
  const calls: string[] = [];
  const client: RunbookToolClient = {
    async callTool(input: ToolCallInput) {
      calls.push(input.name);
      const payload = responses[input.name];
      if (payload === undefined) throw new Error(`unexpected tool call: ${input.name}`);
      return { content: [{ type: "text", text: JSON.stringify(payload) }] };
    },
  };
  return { client, calls };
}

type BenchInputRow = {
  rel: string;
  class: string;
  installed: boolean;
  tuned: { gen_tps: string } | null;
  qualificationStage?: unknown;
};

function benchedRow(rel: string, qualificationStage?: unknown): BenchInputRow {
  return {
    rel,
    class: "reasoning",
    installed: true,
    tuned: { gen_tps: "35.0" },
    ...(qualificationStage === undefined ? {} : { qualificationStage }),
  };
}

function responses(
  overrides: { promotions?: unknown; bench?: BenchInputRow[] } = {},
): Record<string, unknown> {
  return {
    "llamactl.node.ls": { context: null, cluster: null, nodes: [] },
    "llamactl.promotions.list": overrides.promotions ?? [],
    "llamactl.workload.list": { count: 0, workloads: [] },
    "llamactl.server.status": { state: "down" },
    "llamactl.bench.compare": overrides.bench ?? [],
  };
}

async function runAudit(
  overrides: { promotions?: unknown; bench?: BenchInputRow[] } = {},
): Promise<RunbookResult> {
  const { client } = makeClient(responses(overrides));
  return await runRunbook(
    "audit-fleet",
    {},
    {
      log: () => {},
      toolClient: client,
    },
  );
}

function stepResult(result: RunbookResult, tool: string): unknown {
  return result.steps.find((step) => step.tool === tool)!.result;
}

type AuditSummary = {
  promotions: unknown[];
  installedAndBenched: {
    rel: string;
    class: string;
    genTps: string;
    qualificationStage?: unknown;
  }[];
};

describe("audit-fleet qualificationStage reporting", () => {
  test("Q1: experimental installed+benched rows carry qualificationStage into the summary", async () => {
    const rel = "experimental/model.gguf";
    const result = await runAudit({ bench: [benchedRow(rel, "experimental")] });
    const summary = result.summary as AuditSummary;

    expect(summary.installedAndBenched[0]).toEqual({
      rel,
      class: "reasoning",
      genTps: "35.0",
      qualificationStage: "experimental",
    });
  });

  test("Q2: degraded installed+benched rows carry qualificationStage into the summary", async () => {
    const rel = "degraded/model.gguf";
    const result = await runAudit({ bench: [benchedRow(rel, "degraded")] });
    const summary = result.summary as AuditSummary;

    expect(summary.installedAndBenched[0]).toEqual({
      rel,
      class: "reasoning",
      genTps: "35.0",
      qualificationStage: "degraded",
    });
  });

  test("Q3: non-actionable qualification stages stay out of the summary entries", async () => {
    const rows = [
      benchedRow("validated/model.gguf", "validated"),
      benchedRow("candidate/model.gguf", "candidate"),
      benchedRow("production/model.gguf", "production"),
      benchedRow("unstaged/model.gguf"),
      benchedRow("numeric/model.gguf", 7),
    ];
    const result = await runAudit({ bench: rows });
    const summary = result.summary as AuditSummary;

    expect(summary.installedAndBenched).toHaveLength(rows.length);
    for (const [index, row] of rows.entries()) {
      const entry = summary.installedAndBenched[index]!;
      expect(entry).toEqual({ rel: row.rel, class: row.class, genTps: "35.0" });
      expect("qualificationStage" in entry).toBe(false);
    }
  });

  test("Q4: bench.compare counts only installed+benched experimental and degraded rows", async () => {
    const rows: BenchInputRow[] = [
      benchedRow("experimental/installed.gguf", "experimental"),
      benchedRow("experimental/installed-b.gguf", "experimental"),
      benchedRow("degraded/installed.gguf", "degraded"),
      benchedRow("healthy/installed.gguf"),
      {
        rel: "experimental/not-installed.gguf",
        class: "reasoning",
        installed: false,
        tuned: { gen_tps: "35.0" },
        qualificationStage: "experimental",
      },
      {
        rel: "degraded/not-benched.gguf",
        class: "reasoning",
        installed: true,
        tuned: null,
        qualificationStage: "degraded",
      },
    ];
    const result = await runAudit({ bench: rows });
    const summary = result.summary as AuditSummary;

    expect(stepResult(result, "llamactl.bench.compare")).toEqual({
      inspected: 6,
      installedAndBenched: 4,
      experimental: 2,
      degraded: 1,
    });
    expect(summary.installedAndBenched.map((row) => row.rel)).toEqual([
      "experimental/installed.gguf",
      "experimental/installed-b.gguf",
      "degraded/installed.gguf",
      "healthy/installed.gguf",
    ]);
  });

  test("Q5: promotions.list counts flagged rows while summary.promotions passes through unchanged", async () => {
    const promotions = [
      {
        profile: "p",
        preset: "best",
        rel: "experimental/promotion.gguf",
        qualificationStage: "experimental",
      },
      {
        profile: "p",
        preset: "best",
        rel: "experimental/promotion-b.gguf",
        qualificationStage: "experimental",
      },
      {
        profile: "p",
        preset: "best",
        rel: "degraded/promotion.gguf",
        qualificationStage: "degraded",
      },
      { profile: "p", preset: "best", rel: "healthy/promotion-a.gguf" },
      { profile: "p", preset: "best", rel: "healthy/promotion-b.gguf" },
    ];
    const result = await runAudit({ promotions });
    const summary = result.summary as AuditSummary;

    expect(summary.promotions).toEqual(promotions);
    expect(stepResult(result, "llamactl.promotions.list")).toEqual({
      count: 5,
      experimental: 2,
      degraded: 1,
    });
  });

  test("Q6: unflagged fleets report zero experimental and degraded rows", async () => {
    const rows = [benchedRow("healthy/model-a.gguf"), benchedRow("healthy/model-b.gguf")];
    const result = await runAudit({ promotions: [], bench: rows });

    expect(stepResult(result, "llamactl.promotions.list")).toEqual({
      count: 0,
      experimental: 0,
      degraded: 0,
    });
    expect(stepResult(result, "llamactl.bench.compare")).toEqual({
      inspected: rows.length,
      installedAndBenched: rows.length,
      experimental: 0,
      degraded: 0,
    });
  });

  test("Q7: audit-fleet description documents experimental and degraded qualificationStage reporting", () => {
    expect(auditFleet.description).toContain("qualificationStage");
    expect(auditFleet.description).toContain("experimental");
    expect(auditFleet.description).toContain("degraded");
  });
});
