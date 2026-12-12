import { discovery, env as envMod, workloadRuntime } from "@llamactl/core";
import { omitUndefined } from "@llamactl/core/object";

import { getNodeClient, isLocalDispatch } from "../dispatcher.js";

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

const USAGE = `Usage: llamactl discover [filter] [profile] [limit]

Queries Hugging Face for GGUF discovery candidates and classifies them
against your curated catalog.

Filters:
  all                     every row the feed returns
  other | new             (default) rows whose repo isn't already catalogued
  curated | known         rows whose repo is already catalogued
  reasoning | multimodal  filter by class
  general
  fits-16g | fits-32g     rows that fit the named memory envelope
  fits-48g | fits-128g    (forces the matching profile)
  <anything else>         accepted when it matches the class or appears
                          anywhere in the repo id (fallthrough)

Profile: current | all | mac-mini-16g | balanced | macbook-pro-48g | large-128g | small-16g | standard-48g | large-64g | large-96g.
Limit: number of HF repos to scan. Defaults to LOCAL_AI_DISCOVERY_LIMIT.

When a row's rel has the routing stage (catalog stage with qualification
pin/applied overrides, #518) experimental or degraded, its rel= line ends
with qualification=<stage>. This is a signal only: an experimental rel is
served only on an exact model pin and a degraded one is ranked behind
healthy routes. Rows from --node are not annotated because stages are
node-local.
`;

interface DiscoverDeps {
  discover?: typeof discovery.discover;
}

/**
 * Same rule as bench.ts qualificationFlag (#518), duplicated to avoid a
 * cross-command import: only the two routing-relevant stages produce a
 * suffix and every other stage stays silent.
 */
function qualificationFlag(stage: string | undefined): string | null {
  return stage === "experimental" || stage === "degraded" ? stage : null;
}

function printDiscoveryRow(
  row: discovery.DiscoveryRow,
  stages: ReadonlyMap<string, string> | undefined,
): void {
  const cls = padRight(row.class, 11);
  const fit = padRight(row.fit, 10);
  const status = padRight(row.catalogStatus, 11);
  const quant = padRight(row.quant, 6);
  const size = padRight(row.estimatedSize, 10);
  const vision = padRight(row.visionStatus, 11);
  const stage = stages === undefined ? null : qualificationFlag(stages.get(row.rel));
  const qualification = stage === null ? "" : ` qualification=${stage}`;
  process.stdout.write(
    `  ${cls} ${fit} status=${status} quant=${quant} size=${size} vision=${vision} repo=${row.repo}\n`,
  );
  process.stdout.write(
    `             file=${row.file} downloads=${String(row.downloads)} likes=${String(row.likes)} updated=${row.updated} task=${row.pipeline} rel=${row.rel}${qualification}\n`,
  );
  if (row.catalogStatus === "new") {
    // Keep the shell-compatible hint until `llamactl candidate test`
    // lands; today the user still has `llama-candidate-test` in zsh.
    process.stdout.write(`             try: llama-candidate-test ${row.repo}\n`);
  }
}

export async function runDiscover(args: string[], deps: DiscoverDeps = {}): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }

  const filter = args[0] ?? "other";
  const requestedProfile = args[1];
  const limitArg = args[2];
  const limit = limitArg ? Number.parseInt(limitArg, 10) : undefined;

  // Honor --node: the agent's `discover` procedure scans HF + classifies
  // results against the target node's machine profile, so the
  // catalog/fit columns line up with the node where the model would
  // actually run. Local dispatch keeps the original in-process call.
  const result = !isLocalDispatch()
    ? await getNodeClient().discover.query({
        filter,
        ...omitUndefined({ profile: requestedProfile }),
        ...omitUndefined({ limit }),
      })
    : await (deps.discover ?? discovery.discover)({
        filter,
        ...omitUndefined({ requestedProfile }),
        ...omitUndefined({ limit }),
      });

  if (!result) {
    process.stderr.write("Unable to fetch Hugging Face discovery feed\n");
    return 1;
  }

  process.stdout.write(
    `filter=${result.filter} profile=${result.profile} author=${result.author} limit=${String(result.limit)}\n`,
  );

  if (result.rows.length === 0) {
    process.stdout.write("  no-discovery-results\n");
    return 0;
  }

  // The stage map is node-local, so remote `--node` rows are never
  // annotated with this node's stages. Part of #518; same rule as
  // runPromotions in catalog.ts.
  const stages = isLocalDispatch()
    ? workloadRuntime.catalogQualificationStages(envMod.resolveEnv())
    : undefined;

  for (const row of result.rows) {
    printDiscoveryRow(row, stages);
  }

  return 0;
}
