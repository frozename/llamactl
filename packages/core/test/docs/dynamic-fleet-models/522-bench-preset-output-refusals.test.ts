// Part of #522: bench preset output and refusals
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { benchProfileArgs, serverProfileArgs } from "../../../src/bench/launchArgs.js";
import { benchPreset, parseBenchJsonlStats, type RunCli } from "../../../src/bench/runner.js";
import { resolveEnv } from "../../../src/env.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../../../src/safe-fs.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(sectionBody(/^### Reading `llamactl bench preset` output and refusals/) ?? "");
const BENCH = readOrEmpty(join(REPO, "packages/cli/src/commands/bench.ts"));
const RUNNER = readOrEmpty(join(REPO, "packages/core/src/bench/runner.ts"));
const LAUNCH = readOrEmpty(join(REPO, "packages/core/src/bench/launchArgs.ts"));
const ROUTER = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));

const TARGET_REL = "Fam/m.gguf";
const PROFILES = ["default", "throughput", "conservative"] as const;

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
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

function expectArgPair(args: readonly string[], flag: string, value: string): void {
  const at = args.indexOf(flag);
  expect(at, flag).toBeGreaterThanOrEqual(0);
  expect(args[at + 1], flag).toBe(value);
}

function makePresetFixture(temp: ReturnType<typeof makeTempRuntime>): {
  env: NodeJS.ProcessEnv;
  resolved: ReturnType<typeof resolveEnv>;
  binDir: string;
  benchPath: string;
  modelPath: string;
} {
  const binDir = join(temp.devStorage, "bin");
  const env: NodeJS.ProcessEnv = {
    ...envForTemp(temp),
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_SRC: join(temp.devStorage, "missing-llama-cpp-src"),
  };
  const resolved = resolveEnv(env);
  const modelDir = join(temp.modelsDir, "Fam");
  mkdirSync(modelDir, { recursive: true });
  return {
    env,
    resolved,
    binDir,
    benchPath: join(binDir, "llama-bench"),
    modelPath: join(modelDir, "m.gguf"),
  };
}

function writeBenchStub(fixture: ReturnType<typeof makePresetFixture>): void {
  mkdirSync(fixture.binDir, { recursive: true });
  writeFileSync(fixture.benchPath, "#!/bin/sh\nexit 0\n");
  chmodSync(fixture.benchPath, 0o755);
}

function benchJsonl(promptAvg: number, genAvg: number): string {
  const promptRow = JSON.stringify({ n_prompt: 512, n_gen: 0, avg_ts: promptAvg });
  const genRow = JSON.stringify({ n_prompt: 0, n_gen: 128, avg_ts: genAvg });
  return `${promptRow}\n${genRow}\n`;
}

interface ScriptStep {
  code: number;
  stdout: string;
}

function scriptedRunCli(script: readonly ScriptStep[]): {
  runCli: RunCli;
  calls: string[][];
} {
  const calls: string[][] = [];
  let at = 0;
  const runCli: RunCli = (_bin, args) => {
    calls.push([...args]);
    const step = script[at] ?? { code: 1, stdout: "" };
    at += 1;
    return Promise.resolve({ code: step.code, stdout: step.stdout, stderr: "" });
  };
  return { runCli, calls };
}

function unwrapPreset(
  result: Awaited<ReturnType<typeof benchPreset>>,
): Exclude<Awaited<ReturnType<typeof benchPreset>>, { error: string }> {
  if ("error" in result) throw new Error(`unexpected benchPreset error: ${result.error}`);
  return result;
}

describe("#522 bench preset output and refusals", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  beforeEach(() => {
    temp = makeTempRuntime();
  });

  afterEach(() => {
    temp.cleanup();
  });

  test("(1) placement", () => {
    expect(S).toContain("`llamactl bench preset`");

    const heading = "### Reading `llamactl bench preset` output and refusals";
    const previous = "### Reading bench show, history and compare output and arguments";
    const next = "### Reading `llamactl bench vision` output and refusals";

    expect(doc.split(heading).length - 1).toBe(1);
    const at = doc.indexOf(heading);
    expect(at).toBeGreaterThan(doc.indexOf(previous));
    expect(at).toBeLessThan(doc.indexOf(next));
  });

  test("(2) arguments", () => {
    expectDocNeedles([
      "`[target] [auto|text|vision] [--json]`",
      "`parseBenchRunArgs`",
      "`current`",
      "`Unknown bench mode: <mode>`",
      "a third positional is ignored",
      "before the exclusive-group gate and before any `--node` dispatch",
    ]);

    // The shared parseBenchRunArgs rules live in the bench vision section below, not the
    // bench show/history/compare section above, so the pointer must name that section.
    expect(S).toContain(
      'exactly as the "Reading `llamactl bench vision` output and refusals" section below describes',
    );
    expect(S).not.toContain("previous section");

    const preset = enclosingBody(BENCH, "async function runPreset(");
    expect(preset, "runPreset body").not.toBe("");
    expect(preset).toContain('const target = parsed.positional[0] ?? "current";');
    expect(preset).toContain('const modeRaw = parsed.positional[1] ?? "auto";');
    expect(preset).toContain("process.stderr.write(`Unknown bench mode: ${modeRaw}\\n`);");
    expect(preset).not.toMatch(/positional\[[2-9]\]/);

    const unknownModeAt = preset.indexOf("Unknown bench mode:");
    expect(unknownModeAt, "Unknown bench mode").toBeGreaterThanOrEqual(0);
    const refusalAt = preset.indexOf("const refusal = benchLaunchRefusal(target);");
    const remoteAt = preset.indexOf("runPresetRemote(target, modeRaw)");
    expect(refusalAt, "exclusive-group gate").toBeGreaterThanOrEqual(0);
    expect(remoteAt, "remote dispatch").toBeGreaterThanOrEqual(0);
    expect(unknownModeAt).toBeLessThan(refusalAt);
    expect(unknownModeAt).toBeLessThan(remoteAt);
  });

  test("(3) core refusal order and the contrast with vision", async () => {
    expect(S).toContain("`Unknown bench target: <target>`");
    expectAscending(S, [
      "`Unknown bench target: <target>`",
      "`Model file not found: <path>`",
      "`llama-bench binary not found: <bin>`",
      "`Bench preset aborted`",
      "`No successful benchmark profiles for <rel>`",
    ]);
    expect(S).toContain(
      "the model file is checked before the binary, the reverse of `bench vision`",
    );

    const preset = enclosingBody(RUNNER, "export async function benchPreset(");
    expect(preset, "benchPreset body").not.toBe("");
    expectAscending(preset, [
      "Unknown bench target: ${opts.target}",
      "Model file not found: ${modelPath}",
      "llama-bench binary not found: ${bin}",
      'return { error: "Bench preset aborted" };',
      "await runBenchProcess(rel, opts.launchRefusal,",
      "No successful benchmark profiles for ${rel}",
    ]);

    expectAscending(enclosingBody(RUNNER, "async function runBenchProcess("), [
      "gate?.(rel, lease)",
      "return await run()",
      "lease.release?.()",
    ]);
    const fixture = makePresetFixture(temp);
    let runs = 0;
    const countingRun: RunCli = () => {
      runs += 1;
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };
    const missingModel = await benchPreset({
      target: TARGET_REL,
      mode: "text",
      runCli: countingRun,
      resolved: fixture.resolved,
    });
    expect("error" in missingModel).toBe(true);
    if ("error" in missingModel) {
      expect(missingModel.error.startsWith("Model file not found: ")).toBe(true);
    }
    expect(runs).toBe(0);
  });

  test("(4) llama-bench argv per profile", async () => {
    expectDocNeedles([
      "`default`, `throughput` and `conservative`",
      "`-pg 256,64`",
      "`-r 1`",
      "`-ngl 999`",
      "`-o jsonl`",
      "`-fa 1 -b 2048 -ub 512`",
      "`-fa 1 -b 4096 -ub 1024`",
      "`-fa 0 -b 1024 -ub 256`",
      "the mode does not change the argv",
    ]);

    expect(benchProfileArgs("default")).toBe("-fa 1 -b 2048 -ub 512");
    expect(benchProfileArgs("throughput")).toBe("-fa 1 -b 4096 -ub 1024");
    expect(benchProfileArgs("conservative")).toBe("-fa 0 -b 1024 -ub 256");
    expect(LAUNCH).toContain('return "-fa 1 -b 2048 -ub 512";');
    expect(LAUNCH).toContain('return "-fa 1 -b 4096 -ub 1024";');
    expect(LAUNCH).toContain('return "-fa 0 -b 1024 -ub 256";');

    const fixture = makePresetFixture(temp);
    writeFileSync(fixture.modelPath, "");
    writeBenchStub(fixture);

    const textSweep = scriptedRunCli(
      PROFILES.map(() => ({ code: 0, stdout: benchJsonl(100, 10) })),
    );
    const textResult = unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: textSweep.runCli,
        resolved: fixture.resolved,
      }),
    );
    expect(textResult.attempts).toHaveLength(3);
    expect(textSweep.calls).toHaveLength(3);

    for (const [index, profile] of PROFILES.entries()) {
      const args = textSweep.calls[index];
      expect(args, profile).toBeDefined();
      if (args === undefined) continue;
      expectArgPair(args, "-pg", "256,64");
      expectArgPair(args, "-r", "1");
      expectArgPair(args, "-ngl", "999");
      expectArgPair(args, "-o", "jsonl");
      for (const token of benchProfileArgs(profile).split(/\s+/).filter(Boolean)) {
        expect(args, `${profile} ${token}`).toContain(token);
      }
    }

    const visionSweep = scriptedRunCli(
      PROFILES.map(() => ({ code: 0, stdout: benchJsonl(100, 10) })),
    );
    unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "vision",
        runCli: visionSweep.runCli,
        resolved: fixture.resolved,
      }),
    );
    expect(textSweep.calls).toEqual(visionSweep.calls);

    expect(S).toContain(
      "`parseBenchJsonlStats` reads `gen_ts` from the first JSONL row with n_gen > 0",
    );
    expect(S).toContain("`prompt_ts` from the first row with n_prompt > 0 and n_gen 0");
    const twoRows = [
      JSON.stringify({ n_prompt: 512, n_gen: 0, avg_ts: 100 }),
      JSON.stringify({ n_prompt: 0, n_gen: 128, avg_ts: 10 }),
      JSON.stringify({ n_prompt: 256, n_gen: 0, avg_ts: 200 }),
      JSON.stringify({ n_prompt: 0, n_gen: 64, avg_ts: 20 }),
    ].join("\n");
    expect(parseBenchJsonlStats(twoRows)).toEqual({ gen_ts: "10", prompt_ts: "100" });

    // `-pg 256,64` also emits a combined row (n_prompt and n_gen both set); when it comes
    // first, prompt_ts must still come from the pure prompt row, not the combined one.
    const combinedFirst = [
      JSON.stringify({ n_prompt: 256, n_gen: 64, avg_ts: 50 }),
      JSON.stringify({ n_prompt: 512, n_gen: 0, avg_ts: 100 }),
      JSON.stringify({ n_prompt: 0, n_gen: 128, avg_ts: 10 }),
    ].join("\n");
    expect(parseBenchJsonlStats(combinedFirst).prompt_ts).toBe("100");
  });

  test("(5) winner rule", async () => {
    expectDocNeedles([
      "rounded to the nearest integer",
      "ties on gen_ts break on prompt_ts",
      "the earlier profile keeps an exact tie",
      "a profile that exits 0 with no parsable row still counts as a success with `-1`",
      "only when all three profiles exit non-zero",
    ]);

    const fixture = makePresetFixture(temp);
    writeFileSync(fixture.modelPath, "");
    writeBenchStub(fixture);

    const tieSweep = scriptedRunCli([
      { code: 0, stdout: benchJsonl(100, 10.2) },
      { code: 0, stdout: benchJsonl(90, 10.4) },
      { code: 0, stdout: benchJsonl(80, 9) },
    ]);
    const tieResult = unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: tieSweep.runCli,
        resolved: fixture.resolved,
      }),
    );
    expect(tieResult.bestProfile).toBe("default");

    const conservativeSweep = scriptedRunCli([
      { code: 0, stdout: benchJsonl(100, 10.2) },
      { code: 0, stdout: benchJsonl(90, 10.4) },
      { code: 0, stdout: benchJsonl(80, 10.6) },
    ]);
    const conservativeResult = unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: conservativeSweep.runCli,
        resolved: fixture.resolved,
      }),
    );
    expect(conservativeResult.bestProfile).toBe("conservative");

    // gen_ts 10.2 and 10.4 both round to 10, so the later profile's higher prompt_ts wins.
    expect(S).toContain("ties on gen_ts break on prompt_ts (also rounded)");
    const promptBreakSweep = scriptedRunCli([
      { code: 0, stdout: benchJsonl(80, 10.2) },
      { code: 0, stdout: benchJsonl(90, 10.4) },
      { code: 0, stdout: benchJsonl(70, 9) },
    ]);
    const promptBreakResult = unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: promptBreakSweep.runCli,
        resolved: fixture.resolved,
      }),
    );
    expect(promptBreakResult.bestProfile).toBe("throughput");

    // prompt_ts 90.2 and 90.4 both round to 90, so the tie stays with the earlier profile.
    const promptRoundedSweep = scriptedRunCli([
      { code: 0, stdout: benchJsonl(90.2, 10.2) },
      { code: 0, stdout: benchJsonl(90.4, 10.4) },
      { code: 0, stdout: benchJsonl(70, 9) },
    ]);
    const promptRoundedResult = unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: promptRoundedSweep.runCli,
        resolved: fixture.resolved,
      }),
    );
    expect(promptRoundedResult.bestProfile).toBe("default");

    const emptySweep = scriptedRunCli(PROFILES.map(() => ({ code: 0, stdout: "" })));
    const emptyResult = unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: emptySweep.runCli,
        resolved: fixture.resolved,
      }),
    );
    expect(emptyResult.bestProfile).toBe("default");
    expect(emptyResult.gen_ts).toBe("-1");
    expect(parseBenchJsonlStats("")).toEqual({ gen_ts: "-1", prompt_ts: "-1" });

    const profilesFile = join(temp.runtimeDir, "llama-bench-profiles.tsv");
    rmSync(profilesFile, { force: true });
    const failingSweep = scriptedRunCli(PROFILES.map(() => ({ code: 2, stdout: "" })));
    const failed = await benchPreset({
      target: TARGET_REL,
      mode: "text",
      runCli: failingSweep.runCli,
      resolved: fixture.resolved,
    });
    expect("error" in failed).toBe(true);
    if ("error" in failed) {
      expect(failed.error).toBe(`No successful benchmark profiles for ${TARGET_REL}`);
    }
    expect(failingSweep.calls).toHaveLength(3);
    expect(existsSync(profilesFile)).toBe(false);
  });

  test("(6) gate inside the sweep and abort", async () => {
    expectDocNeedles([
      "re-checked before every profile",
      "writes no tuned record and no history row",
      "without the `bench preset: ` prefix",
      "`benchPresetRun`",
      "the local path passes `benchPreset` no signal",
    ]);

    const fixture = makePresetFixture(temp);
    writeFileSync(fixture.modelPath, "");
    writeBenchStub(fixture);

    let refusalChecks = 0;
    const launchRefusal = (): string | null => {
      refusalChecks += 1;
      return refusalChecks === 1 ? null : "REFUSED-X";
    };
    const gatedSweep = scriptedRunCli(
      PROFILES.map(() => ({ code: 0, stdout: benchJsonl(100, 10) })),
    );
    const gated = await benchPreset({
      target: TARGET_REL,
      mode: "text",
      runCli: gatedSweep.runCli,
      resolved: fixture.resolved,
      launchRefusal,
    });
    expect("error" in gated).toBe(true);
    if ("error" in gated) {
      expect(gated.error).toBe("REFUSED-X");
    }
    expect(gatedSweep.calls).toHaveLength(1);
    expect(existsSync(join(temp.runtimeDir, "llama-bench-profiles.tsv"))).toBe(false);
    expect(existsSync(join(temp.runtimeDir, "llama-bench-history.tsv"))).toBe(false);

    const controller = new AbortController();
    controller.abort();
    const abortedSweep = scriptedRunCli(
      PROFILES.map(() => ({ code: 0, stdout: benchJsonl(100, 10) })),
    );
    const aborted = await benchPreset({
      target: TARGET_REL,
      mode: "text",
      runCli: abortedSweep.runCli,
      resolved: fixture.resolved,
      signal: controller.signal,
    });
    expect("error" in aborted).toBe(true);
    if ("error" in aborted) {
      expect(aborted.error).toBe("Bench preset aborted");
    }
    expect(abortedSweep.calls).toHaveLength(0);

    expect(S).toContain("abort signal has already fired at the check before each profile's spawn");
    const midController = new AbortController();
    const midCalls: string[][] = [];
    const abortAfterFirst: RunCli = (_bin, args) => {
      midCalls.push([...args]);
      midController.abort();
      return Promise.resolve({ code: 0, stdout: benchJsonl(100, 10), stderr: "" });
    };
    const midAborted = await benchPreset({
      target: TARGET_REL,
      mode: "text",
      runCli: abortAfterFirst,
      resolved: fixture.resolved,
      signal: midController.signal,
    });
    expect(midAborted).toEqual({ error: "Bench preset aborted" });
    expect(midCalls).toHaveLength(1);
    expect(existsSync(join(temp.runtimeDir, "llama-bench-profiles.tsv"))).toBe(false);

    const preset = enclosingBody(BENCH, "async function runPreset(");
    expect(preset, "runPreset body").not.toBe("");
    expect(preset).toContain("process.stderr.write(`bench preset: ${refusal}\\n`);");
    const callAt = preset.indexOf("result = await bench.benchPreset({");
    expect(callAt, "local benchPreset call").toBeGreaterThanOrEqual(0);
    const callEnd = preset.indexOf("});", callAt);
    expect(callEnd, "local benchPreset call end").toBeGreaterThan(callAt);
    const localCall = preset.slice(callAt, callEnd + 3);
    expect(localCall).not.toContain("signal");

    const report = enclosingBody(BENCH, "function reportPresetResult(");
    expect(report, "reportPresetResult body").not.toBe("");
    expect(report).toContain("process.stderr.write(`${result.error}\\n`);");
    expect(report).toContain("JSON.stringify({ error: result.error }, null, 2)");
  });

  test("(7) output and records", async () => {
    // writeBenchProfile is defined in runner.ts; store.ts only supplies the file paths.
    expect(S).toContain("`writeBenchProfile` (`packages/core/src/bench/runner.ts`)");
    expect(S).not.toContain("`writeBenchProfile` (`packages/core/src/bench/store.ts`)");
    expect(RUNNER).toContain("export function writeBenchProfile(");
    expect(S).toContain("`benchProfileFile` in `packages/core/src/bench/store.ts`");
    expectDocNeedles([
      "`Saved tuned launch profile for <rel>`",
      "`machine=<machine> mode=<mode> ctx=<ctx> build=<build>`",
      "`profile=<profile> gen_tps=<gen_ts> prompt_tps=<prompt_ts>`",
      "a fourth line `qualification=<stage>`",
      "`qualificationStage`",
      "`attempts`",
      "`llama-bench-profiles.tsv`",
      "`llama-bench-history.tsv`",
      "machine, rel, mode, ctx and build",
      "keyed by machine, rel, mode, ctx and build, with nine columns:",
      "a ten-column row to `llama-bench-history.tsv`",
      "ctx is part of the key",
      "`-- profile=<profile> failed (code=<n>) --`",
    ]);

    const report = enclosingBody(BENCH, "function reportPresetResult(");
    expect(report, "reportPresetResult body").not.toBe("");
    expect(report).toContain(
      "process.stdout.write(`Saved tuned launch profile for ${result.rel}\\n`);",
    );
    expect(report).toContain(
      "`machine=${result.machine} mode=${result.mode} ctx=${result.ctx} build=${result.build}\\n`",
    );
    expect(report).toContain(
      "`profile=${result.bestProfile} gen_tps=${result.gen_ts} prompt_tps=${result.prompt_ts}\\n`",
    );
    expect(report).toContain("qualification=${");

    const events = enclosingBody(BENCH, "function forwardBenchEvent(");
    expect(events, "forwardBenchEvent body").not.toBe("");
    expect(events).toContain("`-- profile=${e.profile} --\\n`");
    expect(events).toContain(
      "`-- profile=${e.profile} gen_ts=${e.gen_ts} prompt_ts=${e.prompt_ts} --\\n`",
    );
    expect(events).toContain("`-- profile=${e.profile} failed (code=${String(e.code)}) --\\n`");

    const fixture = makePresetFixture(temp);
    writeFileSync(fixture.modelPath, "");
    writeBenchStub(fixture);
    const profilesFile = join(temp.runtimeDir, "llama-bench-profiles.tsv");
    const historyFile = join(temp.runtimeDir, "llama-bench-history.tsv");
    const script = (): ScriptStep[] => [
      { code: 0, stdout: benchJsonl(100, 10) },
      { code: 0, stdout: benchJsonl(90, 12) },
      { code: 0, stdout: benchJsonl(80, 8) },
    ];

    const firstSweep = scriptedRunCli(script());
    const first = unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: firstSweep.runCli,
        resolved: fixture.resolved,
      }),
    );
    expect(first.bestProfile).toBe("throughput");
    expect(first.attempts).toHaveLength(3);
    for (const attempt of first.attempts) {
      expect(attempt).toHaveProperty("profile");
      expect(attempt).toHaveProperty("gen_ts");
      expect(attempt).toHaveProperty("prompt_ts");
      expect(attempt).toHaveProperty("code");
      expect(attempt).toHaveProperty("success");
    }

    const firstProfiles = readFileSync(profilesFile, "utf8").trim().split("\n");
    expect(firstProfiles).toHaveLength(1);
    const firstProfileCols = firstProfiles[0]?.split("\t") ?? [];
    expect(firstProfileCols).toHaveLength(9);
    expect(firstProfileCols[2]).toBe("text");
    expect(firstProfileCols[5]).toBe(first.bestProfile);
    const firstHistory = readFileSync(historyFile, "utf8").trim().split("\n");
    expect(firstHistory).toHaveLength(1);
    const firstHistoryCols = firstHistory[0]?.split("\t") ?? [];
    expect(firstHistoryCols).toHaveLength(10);
    expect(firstHistoryCols[9]).toBe(serverProfileArgs(first.bestProfile));

    const secondCtx = fixture.resolved.LLAMA_CPP_GEMMA_CTX_SIZE === "8192" ? "4096" : "8192";
    const secondResolved = { ...fixture.resolved, LLAMA_CPP_GEMMA_CTX_SIZE: secondCtx };
    const secondSweep = scriptedRunCli(script());
    const second = unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: secondSweep.runCli,
        resolved: secondResolved,
      }),
    );
    expect(second.ctx).not.toBe(first.ctx);
    expect(readFileSync(profilesFile, "utf8").trim().split("\n")).toHaveLength(2);
    expect(readFileSync(historyFile, "utf8").trim().split("\n")).toHaveLength(2);

    const thirdSweep = scriptedRunCli(script());
    unwrapPreset(
      await benchPreset({
        target: TARGET_REL,
        mode: "text",
        runCli: thirdSweep.runCli,
        resolved: secondResolved,
      }),
    );
    expect(readFileSync(profilesFile, "utf8").trim().split("\n")).toHaveLength(2);
    expect(readFileSync(historyFile, "utf8").trim().split("\n")).toHaveLength(3);
  });

  test("(8) remote", () => {
    expectDocNeedles([
      "`--node`",
      "`bench preset: remote call to '<node>' failed: <message>`",
      "`auto` is not sent",
      "no JSON even under `--json`",
    ]);

    expect(BENCH).toContain(
      "bench preset: remote call to '${getGlobals().nodeName ?? \"\"}' failed: ${(err as Error).message}",
    );
    expect(BENCH).toContain('if (modeRaw !== "auto") input.mode = modeRaw;');

    const start = ROUTER.indexOf("  benchPresetRun: t.procedure");
    expect(start, "benchPresetRun procedure").toBeGreaterThanOrEqual(0);
    const end = ROUTER.indexOf("\n  benchVisionRun:", start);
    expect(end, "benchVisionRun boundary").toBeGreaterThan(start);
    const procedure = ROUTER.slice(start, end);
    expect(procedure).toContain("const refusal = benchLaunchRefusal(input.target);");
    expect(procedure).toContain("signal: sig,");
    expect(procedure).toContain("launchRefusal: benchLaunchRefusal,");
    expect(procedure).toContain('emit({ type: "done-preset", result });');
  });

  test("(9) cited paths", () => {
    expect(S).toContain("`packages/");

    const found = new Set<string>();
    for (const match of S.matchAll(/`(packages\/[^`\s]+)`/g)) {
      const path = match[1];
      if (path !== undefined) found.add(path);
    }
    const paths = [...found].sort();
    expect(paths.length).toBeGreaterThan(0);

    const pinned = new Set([
      "packages/cli/src/commands/bench.ts",
      "packages/core/src/bench/launchArgs.ts",
      "packages/core/src/bench/mode.ts",
      "packages/core/src/bench/runner.ts",
      "packages/core/src/bench/store.ts",
      "packages/core/src/target.ts",
      "packages/remote/src/router.ts",
    ]);
    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(pinned.has(path), path).toBe(true);
    }
  });
});
