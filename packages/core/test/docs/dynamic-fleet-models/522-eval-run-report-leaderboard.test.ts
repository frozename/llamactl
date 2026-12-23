// Part of #522: eval run, report and leaderboard arguments and output
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { existsSync, mkdtempSync, rmSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Eval run, report and leaderboard arguments and output$/);

const evalSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval.ts"));
const dispatcherSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const binSrc = readOrEmpty(join(REPO, "packages/cli/src/bin.ts"));
const sqliteSrc = readOrEmpty(join(REPO, "packages/eval/src/store/sqlite.ts"));

const CITED = [
  "packages/cli/src/bin.ts",
  "packages/cli/src/commands/eval.ts",
  "packages/cli/src/dispatcher.ts",
  "packages/eval/src/store/sqlite.ts",
] as const;

const DEV_STORAGE_MESSAGE =
  'DEV_STORAGE is not set; run eval "$(bun packages/cli/src/bin.ts env --eval)" first';

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

function body(src: string, signature: string): string {
  const b = flat(enclosingBody(src, signature));
  expect(b, `${signature} body`).not.toBe("");
  return b;
}

function expectNeedles(text: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(text, needle).toContain(needle);
  }
}

function citedPackagePaths(text: string): string[] {
  const matches = text.match(/\bpackages\/[A-Za-z0-9_./-]+\.ts\b/g) ?? [];
  return Array.from(new Set(matches)).sort();
}

function expectOrdered(text: string, needles: readonly string[]): void {
  let previous = -1;
  for (const needle of needles) {
    const at = text.indexOf(needle);
    expect(at, needle).toBeGreaterThanOrEqual(0);
    expect(at, `${needle} order`).toBeGreaterThan(previous);
    previous = at;
  }
}

describe("#522 eval run, report and leaderboard arguments and output", () => {
  let tempDir = "";

  afterAll(() => {
    if (tempDir !== "") rmSync(tempDir, { recursive: true, force: true });
  });

  test("T1: section is placed between eval perf refusals and scheduled perf suites", () => {
    section();

    const headingAt = doc.indexOf("### Eval run, report and leaderboard arguments and output");
    expect(headingAt, "after eval perf flag refusals").toBeGreaterThan(
      doc.indexOf("### Flag refusals for eval perf"),
    );
    expect(headingAt, "before scheduled perf suites").toBeLessThan(
      doc.indexOf("### Scheduled perf suites for an arm"),
    );

    const captureAt = doc.indexOf("### Capturing evidence for an arm");
    expect(captureAt, "capturing evidence heading").toBeGreaterThanOrEqual(0);
    expect(doc.slice(captureAt, headingAt), "no intervening top-level heading").not.toMatch(
      /^## /m,
    );
  });

  test("T2: cited implementation paths exist and are exactly the package paths named", () => {
    const s = section();

    for (const path of CITED) {
      expect(s, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    expect(citedPackagePaths(s)).toEqual([...CITED].sort());
  });

  test("T3: eval dispatch, help and unknown-subcommand behavior are documented", () => {
    const s = section();

    const b = body(evalSrc, "export async function runEval(");
    expectOrdered(b, [
      'case "run":',
      'case "report":',
      'case "leaderboard":',
      'case "perf":',
      'case "perf-diff":',
      "case undefined:",
      'case "-h": case "--help": case "help": process.stdout.write(USAGE);',
      "return sub === undefined ? 1 : 0;",
      "default: process.stderr.write(`Unknown eval subcommand: ${sub}\\n\\n${USAGE}`); return 1;",
    ]);

    expectNeedles(s, [
      "`runEval` (`packages/cli/src/commands/eval.ts`) dispatches on the first argument: `run`, `report`, `leaderboard`, `perf` and `perf-diff`.",
      "Typed with no subcommand it prints the eval usage on stdout and exits 1.",
      "`help`, `-h` or `--help` prints the same usage on stdout and exits 0.",
      "Any other subcommand prints `Unknown eval subcommand: <subcommand>`, a blank line, then the usage, all on stderr, and exits 1.",
      "None of these carries a prefix, unlike the strict parser described in [Flag refusals for eval perf](#flag-refusals-for-eval-perf).",
    ]);
  });

  test("T4: eval run argument parsing is documented", () => {
    const s = section();

    const run = body(evalSrc, "async function runEvalRun(");
    expect(run).toContain(
      "const model = args[0]; if (!model) { process.stderr.write(`${USAGE}\\n`); return 1; }",
    );
    expect(run).toContain(
      'if ("error" in parsed) { process.stderr.write(`${parsed.error}\\n`); return 1; } if ("help" in parsed) { process.stdout.write(USAGE); return 0; }',
    );

    const parse = body(evalSrc, "function parseEvalRunFlags(");
    expectOrdered(parse, [
      "for (let i = 1; i < args.length; i++)",
      'if (arg === "--ub") ub = parseUb(args[++i]);',
      'else if (arg.startsWith("--ub=")) ub = parseUb(arg.slice("--ub=".length));',
      'else if (arg === "--all") all = true;',
      'else if (arg === "--url") remoteUrl = args[++i] ?? null;',
      'else if (arg.startsWith("--url=")) remoteUrl = arg.slice("--url=".length);',
      'else if (arg === "-h" || arg === "--help") { return { help: true };',
      "} else { return { error: `Unknown flag: ${arg}` };",
    ]);
    expect(body(evalSrc, "function parseUb(")).toContain('return value === "256" ? 256 : 512;');
    expect(run).toContain("const ubs: (256 | 512)[] = parsed.all ? [256, 512] : [parsed.ub];");
    expect(run).toContain('const modelPath = parsed.remoteUrl ? "" : modelPathForRel(model);');

    expectNeedles(s, [
      "`eval run <model>` takes the model as its first argument, and nothing else is positional (`runEvalRun`).",
      "With no model it writes the full eval usage to stderr and exits 1.",
      "Flags are read only after the model, so a second positional is neither a model nor a flag.",
      "`--url` and `--ub` take their value in the `--flag value` or `--flag=value` form (`parseEvalRunFlags`); every other token prints `Unknown flag: <arg>` on stderr with no prefix and exits 1.",
      "The first bad token wins, so `eval run <model> --typo --help` refuses instead of printing help.",
      "Neither valued flag validates what it was given.",
      "`--url` takes the next token verbatim, even one that starts with `--`, and never checks that it is a URL.",
      "A `--url` with no value, or `--url=` with an empty value, reads as no remote and falls back to a local spawn.",
      "Any `--ub` value other than `256` runs at 512, including a missing value: `--ub=25`, `--ub 256k` and a bare `--ub` all run the 512 unit budget.",
      "`--all` runs 256 and then 512, in that order, in one run directory.",
      "`-h` and `--help` after the model print the usage on stdout and exit 0, while `eval run --help` reads `--help` as the model and never reaches that branch.",
    ]);
  });

  test("T5: --node is plucked in both forms, -n only spaced, and -n=<name> is refused by eval run", () => {
    const s = section();

    expect(body(dispatcherSrc, "function splitEqFlag(")).toContain(
      'if (!arg.startsWith("--")) return null;',
    );
    const extract = body(dispatcherSrc, "export function extractGlobalFlags(");
    expectOrdered(extract, [
      "const split = splitEqFlag(arg);",
      "const key = split ? split[0] : arg;",
      "const next = consumeGlobalFlag(globals, argv, i, key, valueInline);",
    ]);
    expect(dispatcherSrc).toContain('"--node": "nodeName",');
    expect(dispatcherSrc).toContain('"-n": "nodeName",');
    expect(body(evalSrc, "function parseEvalRunFlags(")).toContain(
      "return { error: `Unknown flag: ${arg}` };",
    );

    expectNeedles(s, [
      "`--node` is not an eval flag.",
      "`extractGlobalFlags` (`packages/cli/src/dispatcher.ts`) plucks `--node` out of argv in both the spaced and the `=` form before eval sees anything, but `-n` only in the spaced form: `splitEqFlag` splits on `=` only for arguments that start with `--`.",
      "`-n=<name>` therefore reaches `eval run`, which refuses it after the model with `Unknown flag: -n=<name>` and exits 1.",
    ]);
    expect(s).not.toContain("plucks `--node` and `-n` out of argv");
  });

  test("T6: the node name is only a label and leaderboard filtering needs --", () => {
    const s = section();

    const run = body(evalSrc, "async function runEvalRun(");
    expect(run).toContain('const node = getGlobals().nodeName ?? "local";');

    const extract = body(dispatcherSrc, "export function extractGlobalFlags(");
    expect(extract).toContain('if (arg === "--") { rest.push(...argv.slice(i)); break; }');

    const lb = body(evalSrc, "async function runEvalLeaderboard(");
    expect(lb).not.toContain("getGlobals");
    expect(lb).toContain('if (arg === "--node") node = args[++i] ?? "";');
    expect(lb).toContain("queryRows(db, { ...(node ? { node } : {}), sort_by: sortBy })");

    expectNeedles(s, [
      "When a global flag does name a node, `eval run` never dispatches to it: the run happens in the local CLI process and the node name is only a label stamped on the leaderboard row, `local` when unset.",
      "`eval leaderboard --node <name>` is not a filter either, for the same reason: it lists every node.",
      "Only `llamactl eval leaderboard -- --node <name>` filters, because the global scan stops at `--` and passes the rest through untouched.",
    ]);
  });

  test("T7: eval run refusal order and environment errors are documented", () => {
    const s = section();

    const run = body(evalSrc, "async function runEvalRun(");
    expectOrdered(run, [
      "process.stderr.write(`${USAGE}\\n`)",
      "parseEvalRunFlags(args)",
      '"error" in parsed',
      '"help" in parsed',
      "exclusiveGroupLaunchRefusal(",
      "process.stderr.write(`eval run: ${refusal}\\n`);",
      "evalRunModelSourceEnvRefusal(process.env)",
      "const evalRoot = ensureEvalRoot();",
      "mkdirSync(runDir, { recursive: true });",
      "const db = new Database(dbPath);",
      "modelPathForRel(model)",
      "if (!parsed.remoteUrl && !existsSync(modelPath)) { process.stderr.write(`missing model: ${modelPath}\\n`); db.close(); return 1; }",
      'if (!parsed.remoteUrl && !binaryRoot) { process.stderr.write("LLAMA_CPP_BIN is not set\\n"); db.close(); return 1; }',
    ]);
    expect(body(evalSrc, "function modelPathForRel(")).toContain(
      'if (!models) throw new Error("LLAMA_CPP_MODELS is not set");',
    );
    expect(body(evalSrc, "function ensureEvalRoot(")).toContain(DEV_STORAGE_MESSAGE);
    const envFn = body(evalSrc, "function evalRunModelSourceEnvRefusal(");
    expectNeedles(envFn, [
      '"LLAMA_ARG_MODEL_URL"',
      '"LLAMA_ARG_HF_REPO"',
      '"LLAMA_ARG_DOCKER_REPO"',
      "is set in the environment; the sandbox llama-server would take its model from it instead of the rel the #517 exclusive residency-group gate checks",
    ]);
    expect(binSrc).toContain("const code = await main(parsedArgv);");
    expect(doc).toContain("spawning: `eval run: residency lifecycle refused <model> downloaded");

    expectNeedles(s, [
      "A local run launches inside the exclusive window, so the refusals in `runEvalRun` happen in a fixed order:",
      "The residency pre-launch gate, the `eval run: <refusal>` line of step 8 of the runbook. It only reads the residency store, so it runs before any filesystem write.",
      "After the residency pre-launch gate and before `$DEV_STORAGE` is read, a local run refuses when any of `LLAMA_ARG_MODEL_URL`, `LLAMA_ARG_HF_REPO` or `LLAMA_ARG_DOCKER_REPO` is non-empty: it prints `eval run: <name> is set in the environment; the sandbox llama-server would take its model from it instead of the rel the #517 exclusive residency-group gate checks` on stderr and exits 1 without echoing the value or creating `$DEV_STORAGE/eval`; empty values, `LLAMA_ARG_MODEL`, `LLAMA_ARG_HF_FILE` and `--url` runs are not refused.",
      `\`$DEV_STORAGE\` must be set. Unset, it throws the verbatim message \`${DEV_STORAGE_MESSAGE}\`. Neither \`runEval\` nor \`main\` in \`packages/cli/src/bin.ts\` catches it, so the CLI exits non-zero with the unhandled error.`,
      "`$DEV_STORAGE/eval/<run-ts>/` is created and `leaderboard.sqlite` is opened read-write, which creates the file when none existed.",
      "For a local run only, in this order: `LLAMA_CPP_MODELS is not set` (thrown), then `missing model: <path>` when the resolved file does not exist (exit 1), then `LLAMA_CPP_BIN is not set` (exit 1). A `--url` run skips all three because it spawns nothing.",
      "A run refused at step 4 leaves an empty run directory behind, plus a new empty `leaderboard.sqlite` when none existed.",
    ]);
  });

  test("T8: eval run artifacts, ub matrix and leaderboard persistence are documented", () => {
    const s = section();

    const single = body(evalSrc, "async function runSingleUb(");
    expectNeedles(single, [
      "{ modelPath, catalogName: model, port: 18181, ub: currentUb, ctxSize: 20480 }",
      "join(runDir, `server-ub${String(currentUb)}.log`)",
      "join(runDir, `${basename(model)}-ub${String(currentUb)}.json`)",
      "JSON.stringify({ throughput, toolCalling, contextRetrieval, jsonOutput, row }, null, 2)",
      '"docs", "superpowers", "specs", `${runTs.slice(0, 10)}-model-eval-${basename(model, ".gguf")}.md`',
      "process.stdout.write(`${cardPath}\\n`);",
      "ggufPath: modelPath || `(remote: ${String(remoteUrl)})`",
      "} finally { if (server.proc) await killServer(server); }",
    ]);
    expectOrdered(single, [
      "await runThroughput(server.url)",
      "await runToolCalling(server.url)",
      "await runContextRetrieval(server.url)",
      "await runJsonOutput(server.url)",
      "upsertRow(db, row);",
    ]);
    const run = body(evalSrc, "async function runEvalRun(");
    expect(run).toContain('const runTs = new Date().toISOString().replaceAll(/[:.]/g, "-");');
    expect(sqliteSrc).toContain("PRIMARY KEY (model, node, ub)");
    expect(sqliteSrc).toContain("ON CONFLICT(model, node, ub) DO UPDATE SET");

    expectNeedles(s, [
      "Per unit budget, a local run spawns `$LLAMA_CPP_BIN/llama-server` on port 18181 with a 20480 context, logging to `server-ub<ub>.log` in the run directory, and stops the server afterwards even when a sub-bench throws.",
      "The four sub-benches then run in order: throughput, tool calling, context retrieval, JSON output.",
      "Their result is one row upserted keyed on `(model, node, ub)`, so re-running the same model, node and unit budget replaces the row instead of adding another.",
      "Three things are written. `<model basename>-ub<ub>.json` in the run directory holds the raw sub-bench output and the row.",
      "The card goes to `docs/superpowers/specs/<YYYY-MM-DD>-model-eval-<model>.md`, a path relative to the current directory, not to the repository, and that path is what prints on stdout.",
      "`<YYYY-MM-DD>` is the UTC date of the run and `<model>` is the model basename without `.gguf`.",
      "With `--all` the same path prints twice and the 512 card replaces the 256 card, because both unit budgets compute the same name from the same run timestamp.",
      "With `--url` the card's source line reads `(remote: <url>)` where a GGUF path would be.",
    ]);
  });

  test("T9: eval report behavior is documented", () => {
    const s = section();

    const report = body(evalSrc, "async function runEvalReport(");
    expectNeedles(report, [
      "const model = args[0]; if (!model) return 1;",
      'new Database(join(evalRoot, "leaderboard.sqlite"), { readonly: true })',
      'queryRows(db, { sort_by: "composite" }).filter( (row: { model: string }) => row.model === model, );',
      "const best = rows[0];",
      "fileSizeBytes: Bun.file(modelPathForRel(model)).size,",
      ": [],",
      '`${new Date().toISOString().slice(0, 10)}-model-eval-${basename(model, ".gguf")}.md`',
      "{ depth: 4096, score: best.context_8k_score }",
      "{ depth: 16384, score: best.context_16k_score ?? best.context_8k_score }",
      "return 0;",
    ]);
    expect(report).not.toContain("spawnServer");
    expect(report).not.toContain("existsSync");

    expectNeedles(s, [
      "`eval report <model>` (`runEvalReport`) rebuilds the card from the leaderboard and never touches a server.",
      "With no model it exits 1 and prints nothing.",
      "It opens `leaderboard.sqlite` read-only and takes the highest-composite row for that model across every node and both unit budgets.",
      "It still needs `LLAMA_CPP_MODELS` set, because the card's source line is rebuilt from the model rel, and it does not check that the file exists: a missing GGUF is reported as zero bytes.",
      "With no rows for the model it still writes a card, with no sub-bench sections, and exits 0.",
      "The card is dated today, not the date of the run it reports, so regenerating it later writes a different file.",
      "Its context-retrieval section is coarser than the run's: the 4096 depth repeats the 8k score, and 16k falls back to the 8k score when the row's 16k score is null.",
    ]);
  });

  test("T10: read-only leaderboard failures and leaderboard output are documented", () => {
    const s = section();

    const lb = body(evalSrc, "async function runEvalLeaderboard(");
    expectNeedles(lb, [
      'new Database(join(evalRoot, "leaderboard.sqlite"), { readonly: true })',
      'const cols = [ "model", "node", "ub", "throughput_tps", "tool_call_score", "context_8k_score", "context_16k_score", "json_score", "composite", "asof", ];',
      'row.context_16k_score == null ? "n/a"',
      'else if (arg === "--sort-by") sortBy = parseLeaderboardSort(args[++i] ?? sortBy);',
    ]);
    expect(lb).not.toContain("--json");
    expect(lb).not.toContain("Unknown");
    expect(body(evalSrc, "function parseLeaderboardSort(")).toContain(': "composite";');
    const keys = /const LEADERBOARD_SORT_KEYS = new Set<keyof LeaderboardRow>\(\[([^\]]*)\]\)/.exec(
      evalSrc,
    );
    expect(keys, "LEADERBOARD_SORT_KEYS").not.toBeNull();
    const keyList = (keys?.[1] ?? "").match(/"[a-z0-9_]+"/g) ?? [];
    expect(keyList).toHaveLength(11);
    expect(keyList).toContain('"ttft_ms"');

    const query = body(sqliteSrc, "export function queryRows(");
    const ensureAt = query.indexOf("ensureSchema(db);");
    expect(ensureAt, "queryRows ensures the schema first").toBeGreaterThanOrEqual(0);
    expect(ensureAt, "schema setup precedes SELECT").toBeLessThan(query.indexOf("SELECT"));
    expect(query).toContain("ORDER BY ${orderBy} DESC, model ASC, node ASC, ub ASC");
    expect(enclosingBody(sqliteSrc, "function ensureSchema(")).toContain(
      "CREATE TABLE IF NOT EXISTS leaderboard",
    );

    tempDir = mkdtempSync(join(tmpdir(), "llamactl-522-eval-lb-"));
    const dbPath = join(tempDir, "leaderboard.sqlite");
    expect(() => new Database(dbPath, { readonly: true })).toThrow(/unable to open database file/);
    new Database(dbPath).close();
    const db = new Database(dbPath, { readonly: true });
    try {
      expect(() => {
        db.run("CREATE TABLE IF NOT EXISTS leaderboard (model TEXT NOT NULL)");
      }).toThrow(/attempt to write a readonly database/);
    } finally {
      db.close();
    }

    expectNeedles(s, [
      "While that file holds no table, `eval leaderboard` and `eval report` fail with `attempt to write a readonly database`: both open it read-only and `queryRows` (`packages/eval/src/store/sqlite.ts`) begins with `CREATE TABLE IF NOT EXISTS`, which a read-only connection cannot run.",
      "It clears once any run reaches its first row write.",
      "With no file at all they fail with `unable to open database file`.",
      "`eval leaderboard` (`runEvalLeaderboard`) prints a Markdown table with the columns model, node, ub, throughput_tps, tool_call_score, context_8k_score, context_16k_score, json_score, composite and asof, and a null 16k score reads `n/a`.",
      "There is no `--json` output, and unknown arguments are ignored rather than refused.",
      "The only other flag is `--sort-by`: given `--sort-by <field>`, it accepts any of the eleven row fields, including `ttft_ms`, which is stored but is not one of the columns.",
      "Any other value, or a missing one, falls back to composite.",
      "The order is always descending, then model, node and ub ascending, so `--sort-by ttft_ms` lists the slowest rows first.",
    ]);
  });
});
