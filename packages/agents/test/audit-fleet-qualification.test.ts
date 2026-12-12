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

type AuditOverrides = {
  promotions?: unknown;
  bench?: BenchInputRow[];
  workloads?: unknown[];
  workloadCount?: number;
};

function responses(overrides: AuditOverrides = {}): Record<string, unknown> {
  return {
    "llamactl.node.ls": { context: null, cluster: null, nodes: [] },
    "llamactl.promotions.list": overrides.promotions ?? [],
    "llamactl.workload.list":
      overrides.workloads === undefined
        ? { count: 0, workloads: [] }
        : {
            count: overrides.workloadCount ?? overrides.workloads.length,
            workloads: overrides.workloads,
          },
    "llamactl.server.status": { state: "down" },
    "llamactl.bench.compare": overrides.bench ?? [],
  };
}

async function runAudit(overrides: AuditOverrides = {}): Promise<RunbookResult> {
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
    expect(stepResult(result, "llamactl.workload.list")).toEqual({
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
    expect(auditFleet.description).toContain(
      "promotions, workload.list and bench.compare steps count experimental and degraded rows",
    );
  });

  test("Q8: workload.list counts experimental and degraded rows while summary.workloads passes through unchanged", async () => {
    const workloads = [
      {
        name: "experimental",
        node: "gpu1",
        rel: "experimental/model.gguf",
        gateway: false,
        status: null,
        qualificationStage: "experimental",
      },
      {
        name: "degraded-a",
        node: "gpu1",
        rel: "degraded/model-a.gguf",
        gateway: false,
        status: null,
        qualificationStage: "degraded",
      },
      {
        name: "degraded-b",
        node: "gpu1",
        rel: "degraded/model-b.gguf",
        gateway: false,
        status: null,
        qualificationStage: "degraded",
      },
      {
        name: "validated",
        node: "gpu1",
        rel: "validated/model.gguf",
        gateway: false,
        status: null,
        qualificationStage: "validated",
      },
      {
        name: "numeric",
        node: "gpu1",
        rel: "numeric/model.gguf",
        gateway: false,
        status: null,
        qualificationStage: 7,
      },
      {
        name: "unstaged",
        node: "gpu1",
        rel: "unstaged/model.gguf",
        gateway: false,
        status: null,
      },
    ];
    const result = await runAudit({ workloads });

    expect(stepResult(result, "llamactl.workload.list")).toEqual({
      count: 6,
      experimental: 1,
      degraded: 2,
    });
    expect((result.summary as { workloads: unknown[] }).workloads).toEqual(workloads);
  });

  test("Q9: workload.list reports the tool payload count, not the length of the rows it was sent", async () => {
    const workloads = Array.from({ length: 6 }, (_, index) => ({
      name: `w${String(index)}`,
      node: "gpu1",
      rel: `healthy/model-${String(index)}.gguf`,
      gateway: false,
      status: null,
      ...(index === 0 ? { qualificationStage: "experimental" } : {}),
    }));
    const result = await runAudit({ workloads, workloadCount: 9 });

    expect(stepResult(result, "llamactl.workload.list")).toEqual({
      count: 9,
      experimental: 1,
      degraded: 0,
    });
  });
});
