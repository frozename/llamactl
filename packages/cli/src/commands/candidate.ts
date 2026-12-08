import {
  type bench,
  candidateTest,
  env as envMod,
  type pull,
  workloadRuntime,
} from "@llamactl/core";
import { omitUndefined } from "@llamactl/core/object";

import {
  getGlobals,
  getNodeClient,
  isLocalDispatch,
  matchDoneEvent,
  subscribeRemote,
} from "../dispatcher.js";
import { required } from "../required.js";
import { benchLaunchRefusal, qualificationSuffix } from "./bench.js";

const USAGE = `Usage: llamactl candidate <subcommand>

Subcommands:
  test <hf-repo> [gguf-file] [profile] [--json]
      Full candidate pipeline: pick a file, add to the custom catalog
      as a candidate row if new, pull, benchmark (preset + vision when
      applicable), then print a class-filtered bench compare. A compare row
      whose rel's routing stage (catalog stage with qualification pin/applied
      overrides, #518) is experimental ends with 'qualification=experimental';
      a degraded one ends with 'qualification=degraded', as in bench compare.
      On the local node, when the tested rel's routing stage (catalog stage
      with qualification pin/applied overrides, #518) is experimental or
      degraded, a 'qualification=<stage>' line follows 'rel=<rel>' in the
      summary. --json and --node output are unchanged.
`;

function forwardStream(e: pull.PullEvent | bench.BenchEvent): void {
  if (e.type === "stderr" || e.type === "stdout") {
    process.stderr.write(`${e.line}\n`);
  } else if (e.type === "start") {
    process.stderr.write(`$ ${e.command} ${e.args.join(" ")}\n`);
  } else if (e.type === "profile-start") {
    process.stderr.write(`-- profile=${e.profile} --\n`);
  } else if (e.type === "profile-done") {
    process.stderr.write(
      `-- profile=${e.profile} gen_ts=${e.gen_ts} prompt_ts=${e.prompt_ts} --\n`,
    );
  } else if (e.type === "profile-fail") {
    process.stderr.write(`-- profile=${e.profile} failed (code=${String(e.code)}) --\n`);
  }
}

/**
 * Part of #518: the compare table surfaces the same routing-quality signal as
 * `bench compare` — only experimental and degraded rels are flagged, and only
 * on the tuned line. This is a display signal; the `--json` path is unchanged
 * because the compare rows already carry `qualificationStage`.
 */
export function formatCandidateCompareTable(rows: readonly bench.BenchCompareRow[]): string {
  const pad = (s: string, w: number): string => (s.length >= w ? s : s + " ".repeat(w - s.length));
  const lines: string[] = [];
  for (const row of rows) {
    if (!row.tuned) continue;
    const t = required(row.tuned);
    lines.push(
      `${pad(row.label, 24)} class=${pad(row.class, 11)} gen=${pad(t.gen_tps, 10)} prompt=${pad(t.prompt_tps, 10)} tuned=${pad(t.profile, 12)} mode=${pad(row.mode, 6)} ctx=${pad(row.ctx, 6)} model=${row.rel}${qualificationSuffix(row)}\n`,
    );
    if (row.vision) {
      lines.push(
        `${pad("", 24)} vision=         load_ms=${pad(row.vision.load_ms, 7)} encode_ms=${pad(row.vision.image_encode_ms, 5)} prompt_tps=${pad(row.vision.prompt_tps, 9)} gen_tps=${pad(row.vision.gen_tps, 9)} updated=${row.vision.updated_at}\n`,
      );
    }
  }
  return lines.join("");
}

interface CandidateTestArgs {
  positional: string[];
  json: boolean;
}

function parseCandidateTestArgs(args: string[]): CandidateTestArgs | { exit: number } {
  const positional: string[] = [];
  let json = false;
  for (const arg of args) {
    if (arg === "--json") json = true;
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE);
      return { exit: 0 };
    } else if (arg.startsWith("--")) {
      process.stderr.write(`Unknown flag: ${arg}\n`);
      return { exit: 1 };
    } else positional.push(arg);
  }
  return { positional, json };
}

async function runCandidateTestRemote(
  repo: string,
  file: string | undefined,
  profile: string | undefined,
): Promise<Awaited<ReturnType<typeof candidateTest.candidateTest>> | null> {
  try {
    const input: { repo: string; file?: string; profile?: string } = { repo };
    if (file !== undefined) input.file = file;
    if (profile !== undefined) input.profile = profile;
    return await subscribeRemote<
      pull.PullEvent | bench.BenchEvent,
      Awaited<ReturnType<typeof candidateTest.candidateTest>>
    >({
      subscribe: (handlers) => getNodeClient().candidateTestRun.subscribe(input, handlers),
      onEvent: forwardStream,
      extractDone:
        matchDoneEvent<Awaited<ReturnType<typeof candidateTest.candidateTest>>>(
          "done-candidate-test",
        ),
    });
  } catch (err) {
    process.stderr.write(
      `candidate test: remote call to '${getGlobals().nodeName ?? ""}' failed: ${(err as Error).message}\n`,
    );
    return null;
  }
}

/** Part of #518: the routing qualification stage of a rel, as the catalog
 * stage overlaid by qualification pin/applied overrides. Only the two
 * display-flagged stages are returned; anything else — including a read
 * failure — is undefined so the summary never changes on a catalog error. */
export function candidateSummaryStage(rel: string): "experimental" | "degraded" | undefined {
  let stages: ReturnType<typeof workloadRuntime.catalogQualificationStages>;
  try {
    stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
  } catch {
    return undefined;
  }
  const stage = stages.get(rel);
  return stage === "experimental" || stage === "degraded" ? stage : undefined;
}

/**
 * Part of #518: the human-readable `candidate test` summary as a pure string,
 * so the summary print path (including the compare table and its
 * qualification suffix) is testable without capturing stdout.
 */
export function formatCandidateSummary(
  result: candidateTest.CandidateTestResult,
  qualificationStage?: "experimental" | "degraded",
): string {
  const parts: string[] = [
    [
      `rel=${result.rel}`,
      ...(qualificationStage !== undefined ? [`qualification=${qualificationStage}`] : []),
      `machine=${result.machine} mode=${result.mode} ctx=${result.ctx} build=${result.build}`,
      `curated_added=${result.curatedAdded ? "yes" : "no"}`,
      `pull_code=${String(result.pull.code)} wasMissing=${String(result.pull.wasMissing)}${result.pull.mmproj ? ` mmproj=${result.pull.mmproj}` : ""}`,
      "",
    ].join("\n"),
  ];

  if (result.preset.ran && result.preset.result) {
    const p = result.preset.result;
    parts.push(`preset: profile=${p.bestProfile} gen_tps=${p.gen_ts} prompt_tps=${p.prompt_ts}\n`);
  } else {
    parts.push(`preset skipped: ${result.preset.reason ?? "no reason"}\n`);
  }

  if (result.vision.ran && result.vision.result) {
    const v = result.vision.result;
    parts.push(
      `vision: load_ms=${v.load_ms} encode_ms=${v.image_encode_ms} prompt_tps=${v.prompt_tps} gen_tps=${v.gen_tps}\n`,
    );
  } else {
    parts.push(`vision skipped: ${result.vision.reason ?? "no reason"}\n`);
  }

  parts.push("\ncompare:\n");
  parts.push(formatCandidateCompareTable(result.compare));
  return parts.join("");
}

function printCandidateSummary(
  result: candidateTest.CandidateTestResult,
  qualificationStage?: "experimental" | "degraded",
): void {
  process.stdout.write(formatCandidateSummary(result, qualificationStage));
}

async function runTest(args: string[]): Promise<number> {
  const parsed = parseCandidateTestArgs(args);
  if ("exit" in parsed) return parsed.exit;
  const [repo, file, profile] = parsed.positional;
  if (!repo) {
    process.stderr.write(
      "Usage: llamactl candidate test <hf-repo> [gguf-file] [profile] [--json]\n",
    );
    return 1;
  }

  let result: Awaited<ReturnType<typeof candidateTest.candidateTest>>;
  const local = isLocalDispatch();
  if (local) {
    result = await candidateTest.candidateTest({
      repo,
      ...omitUndefined({ file, profile }),
      onEvent: forwardStream,
      launchRefusal: benchLaunchRefusal,
    });
  } else {
    const remote = await runCandidateTestRemote(repo, file, profile);
    if (remote === null) return 1;
    result = remote;
  }

  if ("error" in result) {
    if (parsed.json) process.stdout.write(`${JSON.stringify({ error: result.error }, null, 2)}\n`);
    else process.stderr.write(`${result.error}\n`);
    return 1;
  }

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  printCandidateSummary(result, local ? candidateSummaryStage(result.rel) : undefined);
  return 0;
}

export async function runCandidate(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "test":
      return await runTest(rest);
    case undefined:
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(USAGE);
      return sub ? 0 : 1;
    default:
      process.stderr.write(`Unknown candidate subcommand: ${sub}\n\n${USAGE}`);
      return 1;
  }
}
