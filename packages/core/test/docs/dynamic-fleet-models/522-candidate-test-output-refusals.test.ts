// Part of #522: what llamactl candidate test prints and refuses
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { candidateTest } from "../../../src/candidateTest.js";
import { resolveEnv } from "../../../src/env.js";
import { existsSync, mkdirSync, readFileSync } from "../../../src/safe-fs.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Reading `llamactl candidate test` output and refusals$/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

const cliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/candidate.ts"));
const coreSrc = readOrEmpty(join(REPO, "packages/core/src/candidateTest.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
const uninstallSrc = readOrEmpty(join(REPO, "packages/core/src/uninstall.ts"));

const CANDIDATE_REPO = "acme/Demo-GGUF";
const CANDIDATE_FILE = "Demo-Q4_K_M.gguf";
const CANDIDATE_REL = "Demo-GGUF/Demo-Q4_K_M.gguf";

let temp: ReturnType<typeof makeTempRuntime>;
let originalEnv: NodeJS.ProcessEnv;

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

function expectAscending(body: string, needles: readonly string[]): void {
  let from = 0;
  for (const needle of needles) {
    const at = body.indexOf(needle, from);
    expect(at, needle).toBeGreaterThanOrEqual(0);
    from = at + needle.length;
  }
}

describe("#522 what llamactl candidate test prints and refuses", () => {
  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [key, value] of Object.entries(envForTemp(temp))) {
      if (value !== undefined) process.env[key] = value;
    }
    const emptyBin = join(temp.devStorage, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    process.env["LLAMA_CPP_BIN"] = emptyBin;
    process.env["LLAMA_CPP_SRC"] = join(temp.devStorage, "no-llama-cpp-src");
    process.env["LOCAL_AI_RECOMMENDATIONS_SOURCE"] = "off";
    mkdirSync(temp.runtimeDir, { recursive: true });
    mkdirSync(temp.modelsDir, { recursive: true });
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) Reflect.deleteProperty(process.env, key);
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value !== undefined) process.env[key] = value;
    }
    temp.cleanup();
  });

  test("T1: section is placed between candidate qualification and get workloads", () => {
    section();

    const headingAt = doc.indexOf("### Reading `llamactl candidate test` output and refusals");
    expect(headingAt, "after the candidate qualification section").toBeGreaterThan(
      doc.indexOf("### Reading the qualification flag in candidate test and workload.list"),
    );
    expect(headingAt, "before the get workloads qualification section").toBeLessThan(
      doc.indexOf("### Reading the qualification flag in get workloads"),
    );
  });

  test("T2: cited implementation files exist and carry the documented symbols", () => {
    const s = section();

    for (const path of [
      "packages/cli/src/commands/candidate.ts",
      "packages/core/src/candidateTest.ts",
      "packages/remote/src/router.ts",
    ]) {
      expect(s, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    expectNeedles(cliSrc, [
      "function parseCandidateTestArgs(",
      "export function formatCandidateSummary(",
      "Unknown flag: ",
      "Unknown candidate subcommand: ",
      "Usage: llamactl candidate test <hf-repo> [gguf-file] [profile] [--json]",
      "candidate test: remote call to '",
    ]);
    expectNeedles(coreSrc, [
      "Unable to resolve a candidate file for ",
      "Pull failed (code=",
      "llama-bench binary not found: ",
      "Reusing tuned profile for ",
      "Not multimodal (class=",
      "llama-mtmd-cli binary not found: ",
      "LLAMA_CPP_AUTO_BENCH_VISION=off",
      "No local mmproj sibling for ",
      "Reusing vision bench record for ",
      'scope: "candidate"',
    ]);
    expectNeedles(routerSrc, [
      "candidateTestRun: t.procedure",
      'if ("error" in result) throw new Error(result.error);',
    ]);
  });

  test("T3: summary lines match the formatter literals", () => {
    const s = section();

    const summaryLiterals = [
      { documented: "`rel=<rel>`", implementation: "rel=${result.rel}" },
      {
        documented: "`machine=<machine> mode=<mode> ctx=<ctx> build=<build>`",
        implementation:
          "machine=${result.machine} mode=${result.mode} ctx=${result.ctx} build=${result.build}",
      },
      {
        documented: "`curated_added=yes|no`",
        implementation: 'curated_added=${result.curatedAdded ? "yes" : "no"}',
      },
      {
        documented: "`pull_code=<code> wasMissing=<bool>`",
        implementation:
          "pull_code=${String(result.pull.code)} wasMissing=${String(result.pull.wasMissing)}",
      },
      { documented: "`mmproj=<file>`", implementation: "mmproj=${result.pull.mmproj}" },
      {
        documented: "`preset: profile=<p> gen_tps=<g> prompt_tps=<p>`",
        implementation:
          "preset: profile=${p.bestProfile} gen_tps=${p.gen_ts} prompt_tps=${p.prompt_ts}",
      },
      {
        documented: "`preset skipped: <reason>`",
        implementation: 'preset skipped: ${result.preset.reason ?? "no reason"}',
      },
      { documented: "`vision: load_ms=`", implementation: "vision: load_ms=${v.load_ms}" },
      {
        documented: "`vision skipped: <reason>`",
        implementation: 'vision skipped: ${result.vision.reason ?? "no reason"}',
      },
      { documented: "`compare:`", implementation: "compare:" },
    ] as const;

    const summaryBody = enclosingBody(cliSrc, "export function formatCandidateSummary(");
    expect(summaryBody, "formatCandidateSummary body").not.toBe("");
    for (const { documented, implementation } of summaryLiterals) {
      expect(s, documented).toContain(documented);
      expect(summaryBody, documented).toContain(implementation);
    }
    expectNeedles(s, [
      "`mmproj=<file>` is optional",
      "`pull_code` is always 0 in a printed summary",
      "a non-zero pull returns the error first",
    ]);
  });

  test("T4: preset skips are ordered and bench failure semantics are fixed", () => {
    const s = section();

    expectAscending(s, [
      "llama-bench binary not found:",
      "Reusing tuned profile for",
      "exclusive-group launch refusal",
    ]);
    expectNeedles(s, [
      "`LLAMA_CPP_AUTO_TUNE_ON_PULL` is not consulted",
      "a failed `benchPreset` ends the whole run with an error",
      "a vision failure becomes a `vision skipped:` reason",
    ]);

    const presetBody = enclosingBody(coreSrc, "async function runPresetStep(");
    expect(presetBody, "runPresetStep body").not.toBe("");
    expect(presetBody).not.toContain("AUTO_TUNE");
    expectAscending(presetBody, [
      "llama-bench binary not found",
      "Reusing tuned profile",
      "launchRefusal",
    ]);
    expect(presetBody).toContain('if ("error" in out) return { error: out.error };');

    const visionBody = enclosingBody(coreSrc, "async function runVisionStep(");
    expect(visionBody).toContain("return { ran: false, reason: out.error };");
  });

  test("T5: vision skips are ordered and local mmproj is authoritative", () => {
    const s = section();

    expectAscending(s, [
      "Not multimodal (class=",
      "llama-mtmd-cli binary not found:",
      "LLAMA_CPP_AUTO_BENCH_VISION=off",
      "No local mmproj sibling for",
      "Reusing vision bench record for",
      "launch refusal",
    ]);
    expectNeedles(s, [
      "a local mmproj counts as multimodal",
      "even when the catalog class is not multimodal",
    ]);

    const visionBody = enclosingBody(coreSrc, "async function runVisionStep(");
    expect(visionBody, "runVisionStep body").not.toBe("");
    expectAscending(visionBody, [
      "Not multimodal (class=",
      "llama-mtmd-cli binary not found:",
      "LLAMA_CPP_AUTO_BENCH_VISION=off",
      "No local mmproj sibling for",
      "Reusing vision bench record for",
      "launchRefusal",
    ]);
    expect(visionBody, "local mmproj counts as multimodal").toContain(
      'const isMultimodal = ctx.entryClass === "multimodal" || ctx.localMmproj !== null;',
    );
  });

  test("T6: failed pulls keep the candidate row and re-runs skip the curated add", async () => {
    const s = section();
    expectNeedles(s, [
      "the candidate row stays after a failed pull",
      "a re-run reports `curated_added=no`",
      "the rel shows in `catalog list`",
      "`llamactl uninstall <rel>` removes it without `--force`",
      "`packages/core/src/uninstall.ts` refuses only a non-candidate scope",
    ]);
    expect(s).not.toContain("needs `--force` to uninstall");
    const uninstallBody = enclosingBody(uninstallSrc, "export function uninstall(");
    expect(uninstallBody, "uninstall body").not.toBe("");
    expect(uninstallBody).toContain(
      'if (report.scope && report.scope !== "candidate" && !force) {',
    );

    const resolved = resolveEnv(process.env);
    const failed = await candidateTest({
      repo: CANDIDATE_REPO,
      file: CANDIDATE_FILE,
      runHf: () => Promise.resolve(7),
      resolved,
      env: process.env,
    });
    expect(failed).toEqual({
      error: "Pull failed (code=7) for Demo-GGUF/Demo-Q4_K_M.gguf",
    });

    const catalogRows = readFileSync(resolved.LOCAL_AI_CUSTOM_CATALOG_FILE, "utf8").split("\n");
    const row = catalogRows.find((line) => line.includes(`\t${CANDIDATE_REL}\t`));
    expect(row, "candidate catalog row").toBeDefined();
    expect(row?.split("\t")[4]).toBe("candidate");

    const rerun = await candidateTest({
      repo: CANDIDATE_REPO,
      file: CANDIDATE_FILE,
      runHf: () => Promise.resolve(0),
      resolved,
      env: process.env,
    });
    if ("error" in rerun) throw new Error(`unexpected candidateTest error: ${rerun.error}`);
    expect(rerun.curatedAdded).toBe(false);
    expect(rerun.preset.ran).toBe(false);
    expect(rerun.preset.reason?.startsWith("llama-bench binary not found: ")).toBe(true);
    expect(rerun.vision.ran).toBe(false);
    expect(rerun.vision.reason?.startsWith("Not multimodal (class=")).toBe(true);
  });

  test("T7: argument parsing, help, usage, and subcommand refusals are documented", () => {
    const s = section();

    expectNeedles(s, [
      "`candidate test` with no repo prints",
      "Usage: llamactl candidate test <hf-repo> [gguf-file] [profile] [--json]",
      "on stderr",
      "exits 1",
      "`-h`/`--help` anywhere in the args",
      "full `llamactl candidate` usage",
      "on stdout",
      "exits 0",
      "unknown `--` flag seen earlier wins",
      "`Unknown flag: <arg>`",
      "single-dash arguments other than `-h` are positionals",
      "positionals after the third are ignored",
      "`llamactl candidate` with no subcommand",
      "`help`/`-h`/`--help` exit 0",
      "`Unknown candidate subcommand: <sub>`",
    ]);

    const parser = enclosingBody(cliSrc, "function parseCandidateTestArgs(");
    expect(parser, "parseCandidateTestArgs body").not.toBe("");
    expectNeedles(parser, [
      "process.stdout.write(USAGE);",
      "return { exit: 0 };",
      "Unknown flag: ",
      "return { exit: 1 };",
      "positional.push(arg)",
    ]);
    expect(parser).not.toContain('arg.startsWith("-")');
    const helpAt = parser.indexOf('arg === "-h" || arg === "--help"');
    const unknownFlagAt = parser.indexOf('arg.startsWith("--")');
    expect(helpAt, "help branch").toBeGreaterThanOrEqual(0);
    expect(unknownFlagAt, "unknown --flag branch after help").toBeGreaterThan(helpAt);

    const runTestBody = enclosingBody(cliSrc, "async function runTest(");
    expect(runTestBody).toContain("const [repo, file, profile] = parsed.positional;");
    const runCandidateBody = enclosingBody(cliSrc, "export async function runCandidate(");
    expect(runCandidateBody).toContain("return sub ? 0 : 1;");
  });

  test("T8: json output and remote error translation are documented", () => {
    const s = section();

    expectNeedles(s, [
      "`--json` prints the result unchanged",
      "exit 0",
      '`{"error": ...}` on stdout',
      "exit 1",
      "without `--json` the error goes to stderr",
      "with `--node`",
      "`candidateTestRun` throws on an error result",
      "`candidate test: remote call to '<node>' failed: <message>`",
      "even with `--json`",
      "no JSON error",
    ]);

    const runTestBody = enclosingBody(cliSrc, "async function runTest(");
    expect(runTestBody, "runTest body").not.toBe("");
    expectNeedles(runTestBody, [
      "JSON.stringify({ error: result.error }, null, 2)",
      "if (remote === null) return 1;",
      "JSON.stringify(result, null, 2)",
    ]);
    const remoteNullAt = runTestBody.indexOf("if (remote === null) return 1;");
    const errorAt = runTestBody.indexOf('if ("error" in result)');
    expect(remoteNullAt, "remote failure return").toBeGreaterThanOrEqual(0);
    expect(errorAt, "local error handling after remote return").toBeGreaterThan(remoteNullAt);
  });
});
