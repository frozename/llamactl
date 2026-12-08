import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { env as envMod, workloadRuntime } from "@llamactl/core";
import { type LeaderboardRow, type QueryFilter, queryRows } from "@llamactl/eval";
import { toTextContent } from "@novaproto/mcp-shared";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { z } from "zod";

import { existsSync } from "../safe-fs.js";

const deprecatedToolWarnings = new Set<string>();

function warnDeprecatedToolAlias(oldName: string, newName: string): void {
  if (deprecatedToolWarnings.has(oldName)) return;
  deprecatedToolWarnings.add(oldName);
  console.error(`[llamactl-mcp] deprecated: ${oldName} -> ${newName}; will be removed`);
}

function leaderboardDbPath(): string {
  const root = process.env["DEV_STORAGE"] ?? "";
  return join(root, "eval", "leaderboard.sqlite");
}

const leaderboardInputSchema = {
  node: z.string().optional(),
  min_throughput: z.number().optional(),
  min_tool_call_score: z.number().optional(),
  sort_by: z
    .enum([
      "model",
      "node",
      "ub",
      "throughput_tps",
      "ttft_ms",
      "tool_call_score",
      "context_8k_score",
      "context_16k_score",
      "json_score",
      "composite",
      "asof",
    ])
    .optional(),
};

/** The leaderboard `model` is the rel the eval run launched (modelPathForRel),
 *  and the stage map is the catalog stage with the qualification pin/applied
 *  overrides applied on top (#518). The join uses the raw `model` spelling, as
 *  bench.history does, so a non-canonical spelling is not flagged. The flag is
 *  a signal only: it never changes ranking or filtering. */
function withLeaderboardQualificationStage(
  row: LeaderboardRow,
  stages: ReadonlyMap<string, string>,
): LeaderboardRow | (LeaderboardRow & { qualificationStage: "experimental" | "degraded" }) {
  const stage = stages.get(row.model);
  if (stage !== "experimental" && stage !== "degraded") return row;
  return { ...row, qualificationStage: stage };
}

function handleModelsLeaderboard(input: {
  node?: string | undefined;
  min_throughput?: number | undefined;
  min_tool_call_score?: number | undefined;
  sort_by?: QueryFilter["sort_by"];
}): { content: { type: "text"; text: string }[] } {
  const dbPath = leaderboardDbPath();
  if (!existsSync(dbPath)) {
    return toTextContent([]);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const filter: QueryFilter = {
      ...(input.node !== undefined ? { node: input.node } : {}),
      ...(input.min_throughput !== undefined ? { min_throughput: input.min_throughput } : {}),
      ...(input.min_tool_call_score !== undefined
        ? { min_tool_call_score: input.min_tool_call_score }
        : {}),
      ...(input.sort_by !== undefined ? { sort_by: input.sort_by } : {}),
    };
    const rows = queryRows(db, filter);
    const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
    return toTextContent(rows.map((row) => withLeaderboardQualificationStage(row, stages)));
  } finally {
    db.close();
  }
}

export function registerModelsLeaderboardTool(server: McpServer): void {
  server.registerTool(
    "llamactl.models.leaderboard",
    {
      title: "llamactl models leaderboard",
      description:
        "Read the eval leaderboard SQLite store and return sortable model rows. Rows whose model is a rel at routing stage (catalog stage with qualification pin/applied overrides, #518) experimental or degraded carry `qualificationStage`: an experimental rel is served only on an exact model pin and a degraded one is served but ranked behind healthy routes. Other rows are unchanged, and the flag never changes row order or filters.",
      inputSchema: leaderboardInputSchema,
    },
    handleModelsLeaderboard,
  );

  server.registerTool(
    "llamactl_models_leaderboard",
    {
      title: "llamactl models leaderboard (deprecated)",
      description:
        "[DEPRECATED — use llamactl.models.leaderboard] Backward-compatible alias for llamactl.models.leaderboard.",
      inputSchema: leaderboardInputSchema,
    },
    (input) => {
      warnDeprecatedToolAlias("llamactl_models_leaderboard", "llamactl.models.leaderboard");
      return handleModelsLeaderboard(input);
    },
  );
}
