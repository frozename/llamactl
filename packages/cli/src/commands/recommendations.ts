import { recommendations } from "@llamactl/core";

import { getNodeClient, isLocalDispatch } from "../dispatcher.js";

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function formatRow(row: recommendations.RecommendationRow): string {
  const target = padRight(row.target, 9);
  const label = padRight(row.label, 24);
  const className = padRight(row.class, 11);
  const scope = padRight(row.scope, 16);
  const quant = padRight(row.quant, 6);
  const ctx = padRight(row.ctx, 6);
  const promotedNote =
    row.promoted === "env" ? " promoted=env" : row.promoted === "file" ? " promoted=file" : "";
  const skippedNote =
    row.skippedExperimental && row.skippedExperimental.length > 0
      ? " skipped-experimental=" +
        row.skippedExperimental.map((s) => `${s.source}:${s.rel}`).join(",")
      : "";
  const qualificationNote =
    row.qualificationStage === "experimental" || row.qualificationStage === "degraded"
      ? ` qualification=${row.qualificationStage}`
      : "";
  return `  ${target} ${label} class=${className} scope=${scope} quant=${quant} ctx=${ctx} model=${row.rel}${promotedNote}${skippedNote}${qualificationNote}`;
}

const USAGE = `Usage: llamactl recommendations [current|all|<profile>]

Prints the recommended preset ladder (best, vision, balanced, fast, qwen,
qwen27) per machine profile, with class, scope, quant, ctx, rel, any
active env/file promotion, and a live Hugging Face summary when the
rel is catalogued and HF lookups are enabled. Also shows any env/file
promotion skipped because its rel is experimental. Rows whose rel is
staged experimental or degraded (catalog stage with qualification
pin/applied overrides) end with " qualification=experimental" or
" qualification=degraded"; an experimental builtin is still shown
because no lower preset layer exists.
`;

function printProfileBlock(profile: string, rows: recommendations.RecommendationRow[]): void {
  process.stdout.write(`profile=${profile}\n`);
  for (const row of rows) {
    process.stdout.write(`${formatRow(row)}\n`);
    if (row.hf) process.stdout.write(`             hf=${row.hf}\n`);
  }
  process.stdout.write("\n");
}

export async function runRecommendations(args: string[]): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }

  const requested = args[0] ?? "current";

  // Honor --node: when remote, the agent's `recommendations` tRPC
  // procedure resolves the profile against the target node's own
  // hardware (so `--node mac-mini recommendations current` reports
  // `mac-mini-16g`, not the MacBook's profile). Falls back to local
  // for the no-node and local-node paths.
  if (!isLocalDispatch()) {
    const blocks = await getNodeClient().recommendations.query(requested);
    for (const block of blocks) {
      printProfileBlock(block.profile, block.rows);
    }
    return 0;
  }

  const profiles = recommendations.expandRequestedProfile(requested);

  for (const profile of profiles) {
    const rows = await recommendations.recommendationsWithHf(profile);
    printProfileBlock(profile, rows);
  }

  return 0;
}
