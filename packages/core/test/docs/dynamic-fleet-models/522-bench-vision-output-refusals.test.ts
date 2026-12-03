// Part of #522: bench vision output and refusals
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { benchVision, type RunCli } from "../../../src/bench/runner.js";
import { resolveEnv } from "../../../src/env.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "../../../src/safe-fs.js";
import { resolveTarget } from "../../../src/target.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = flat(sectionBody(/^### Reading `llamactl bench vision` output and refusals/) ?? "");
const BENCH = readOrEmpty(join(REPO, "packages/cli/src/commands/bench.ts"));
const RUNNER = readOrEmpty(join(REPO, "packages/core/src/bench/runner.ts"));
const STORE = readOrEmpty(join(REPO, "packages/core/src/bench/store.ts"));
const MMPROJ = readOrEmpty(join(REPO, "packages/core/src/mmproj.ts"));
const ROUTER = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
const TARGET = readOrEmpty(join(REPO, "packages/core/src/target.ts"));
const COMPARE = readOrEmpty(join(REPO, "packages/core/src/bench/compare.ts"));

const TARGET_REL = "Fam/m.gguf";
const MTMD_STDERR = [
  "llama-mtmd-cli: load time =  1234.56 ms",
  "llama-mtmd-cli: image slice encoded in 789.0 ms",
  "llama-mtmd-cli: prompt eval time =  50.25 ms per token (  55.5 tokens per second)",
  "llama-mtmd-cli: eval time =  100.0 ms per token (   10.2 tokens per second)",
].join("\n");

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

function makeVisionFixture(temp: ReturnType<typeof makeTempRuntime>): {
  env: NodeJS.ProcessEnv;
  resolved: ReturnType<typeof resolveEnv>;
  modelPath: string;
  mmprojPath: string;
} {
  const binDir = join(temp.devStorage, "bin");
  const env: NodeJS.ProcessEnv = {
    ...envForTemp(temp),
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_SRC: join(temp.devStorage, "missing-llama-cpp-src"),
  };
  const resolved = resolveEnv(env);
  mkdirSync(binDir, { recursive: true });
  const mtmd = join(binDir, "llama-mtmd-cli");
  writeFileSync(mtmd, "#!/bin/sh\nexit 0\n");
  chmodSync(mtmd, 0o755);
  const modelDir = join(temp.modelsDir, "Fam");
  mkdirSync(modelDir, { recursive: true });
  return {
    env,
    resolved,
    modelPath: join(modelDir, "m.gguf"),
    mmprojPath: join(modelDir, "mmproj-x.gguf"),
  };
}

describe("#522 bench vision output and refusals", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  beforeEach(() => {
    temp = makeTempRuntime();
  });

  afterEach(() => {
    temp.cleanup();
  });

  test("(1) placement", () => {
    expect(S).toContain("`llamactl bench vision`");

    const heading = "### Reading `llamactl bench vision` output and refusals";
    const previous = "### Reading bench show, history and compare output and arguments";
    const next = "### Reading the qualification flag in candidate test and workload.list";

    expect(doc.split(heading).length - 1).toBe(1);
    const at = doc.indexOf(heading);
    expect(at).toBeGreaterThan(doc.indexOf(previous));
    expect(at).toBeLessThan(doc.indexOf(next));
  });

  test("(2) argument parsing", () => {
    expectDocNeedles([
      "`--json`",
      "`-h` or `--help`",
      "`Unknown flag: <flag>`",
      "stdout",
      "stderr",
      "exits 0",
      "exits 1",
      "`current`",
      "first",
      "the left-to-right scan stops at the first `-h` or `--help` (exit 0) or an unknown `--` flag (exit 1)",
      "a single-dash argument other than `-h` is positional",
      "only the first positional is the target",
      "later positionals are ignored",
    ]);

    const parser = enclosingBody(BENCH, "function parseBenchRunArgs(");
    expect(parser, "parseBenchRunArgs body").not.toBe("");
    expect(parser).toContain("process.stderr.write(`Unknown flag: ${arg}\\n`);");
    expect(parser).toContain('if (arg === "--json") json = true;');
    expect(parser).toContain('arg === "-h" || arg === "--help"');
    expect(parser).toContain("positional.push(arg)");
    const helpAt = parser.indexOf('arg === "-h" || arg === "--help"');
    const unknownAt = parser.indexOf('arg.startsWith("--")');
    expect(helpAt, "help branch").toBeGreaterThanOrEqual(0);
    expect(unknownAt, "unknown --flag branch after help").toBeGreaterThan(helpAt);

    const vision = enclosingBody(BENCH, "async function runVision(");
    expect(vision, "runVision body").not.toBe("");
    expect(vision).toContain('const target = parsed.positional[0] ?? "current";');
    expect(vision).not.toMatch(/positional\[[1-9]\]/);
  });

  test("(3) local refusal order and messages", () => {
    expectDocNeedles(["`Unknown bench target: <target>`"]);

    const vision = enclosingBody(RUNNER, "export async function benchVision(");
    expect(vision, "benchVision body").not.toBe("");
    expectAscending(vision, [
      "Unknown bench target: ${opts.target}",
      "llama-mtmd-cli binary not found: ${bin}",
      "Model file not found: ${modelPath}",
      "Invalid rel: ${rel}",
      "No mmproj sibling found for ${rel}; vision bench requires a multimodal projector",
      "llama-mtmd-cli failed (code=${String(result.code)})",
      "Failed to parse timing from llama-mtmd-cli output",
    ]);
    expect(RUNNER).toContain("LOCAL_AI_BENCH_IMAGE=${override}: file not found");
    expect(MMPROJ).toContain('lower.startsWith("mmproj") || lower.includes("mmproj")');

    const runVisionBody = enclosingBody(BENCH, "async function runVision(");
    expect(runVisionBody, "runVision body").not.toBe("");
    const refusalAt = runVisionBody.indexOf("const refusal = benchLaunchRefusal(target);");
    const coreAt = runVisionBody.indexOf("result = await bench.benchVision({");
    expect(refusalAt, "benchLaunchRefusal call").toBeGreaterThanOrEqual(0);
    expect(coreAt, "bench.benchVision call after the refusal").toBeGreaterThan(refusalAt);
    expect(runVisionBody).toContain("process.stderr.write(`bench vision: ${refusal}\\n`);");

    expectAscending(S, [
      "`Unknown bench target: <target>`",
      "`llama-mtmd-cli binary not found: <bin>`",
      "`Model file not found: <path>`",
      "`Invalid rel: <rel>`",
      "`No mmproj sibling found for <rel>; vision bench requires a multimodal projector`",
      "`LOCAL_AI_BENCH_IMAGE=<path>: file not found`",
      "`llama-mtmd-cli failed (code=<n>)`",
      "last 20",
      "`Failed to parse timing from llama-mtmd-cli output`",
      "`bench vision: residency lifecycle refused",
    ]);
    expect(S).toContain("`Unknown model target`");
  });

  test("(4) output shapes", () => {
    expectDocNeedles([
      "`Saved vision bench record for <rel>`",
      "`machine=<machine> rel=<rel> ctx=<ctx> build=<build>`",
      "`load_ms=<load_ms> image_encode_ms=<image_encode_ms> prompt_tps=<prompt_tps> gen_tps=<gen_tps>`",
      '`{"error": ...}` prints on stdout under `--json`',
      "JSON keys `mmproj` and `image`",
      "`mmproj`",
      "`image`",
      "the text error prints on stderr",
      "the exclusive-group refusal prints on stderr even under `--json`",
    ]);

    const report = enclosingBody(BENCH, "function reportVisionResult(");
    expect(report, "reportVisionResult body").not.toBe("");
    expect(report).toContain(
      "process.stdout.write(`Saved vision bench record for ${result.rel}\\n`);",
    );
    expect(report).toContain(
      "`machine=${result.machine} rel=${result.rel} ctx=${result.ctx} build=${result.build}\\n`",
    );
    expect(report).toContain(
      "`load_ms=${result.load_ms} image_encode_ms=${result.image_encode_ms} prompt_tps=${result.prompt_tps} gen_tps=${result.gen_tps}\\n`",
    );
    expect(report).toContain("JSON.stringify({ error: result.error }, null, 2)");
    expect(report).toContain("process.stderr.write(`${result.error}\\n`);");
  });

  test("(5) hermetic benchVision behaviour with an injected runner", async () => {
    expectDocNeedles([
      "`bench-vision.tsv`",
      "machine, rel and build",
      "ctx is not part of it",
      "`bench-assets/reference-1x1.png`",
      "`LOCAL_AI_BENCH_IMAGE`",
      "`Describe the image in one sentence.`",
      "`-n 32`",
      "`-ngl 999`",
      "`--no-warmup`",
      "`mmproj`",
    ]);
    expect(
      S.includes("no `llama-bench-history.tsv` row") || S.includes("no history row"),
      "no history row needle",
    ).toBe(true);

    const fixture = makeVisionFixture(temp);
    const { resolved } = fixture;
    expect(TARGET).toContain('if (raw.endsWith(".gguf") || raw.includes("/")) return raw;');
    expect(resolveTarget(TARGET_REL)).toBe(TARGET_REL);

    let unexplainedRuns = 0;
    const countingRun: RunCli = () => {
      unexplainedRuns += 1;
      return Promise.resolve({ code: 0, stdout: "", stderr: MTMD_STDERR });
    };

    expect(S).toContain("`Model file not found: <path>`");
    const missingModel = await benchVision({
      target: TARGET_REL,
      runCli: countingRun,
      resolved,
    });
    expect("error" in missingModel).toBe(true);
    if ("error" in missingModel) {
      expect(missingModel.error.startsWith("Model file not found: ")).toBe(true);
    }
    expect(unexplainedRuns).toBe(0);

    writeFileSync(fixture.modelPath, "");
    expect(S).toContain(
      "`No mmproj sibling found for <rel>; vision bench requires a multimodal projector`",
    );
    const missingMmproj = await benchVision({
      target: TARGET_REL,
      runCli: countingRun,
      resolved,
    });
    expect("error" in missingMmproj).toBe(true);
    if ("error" in missingMmproj) {
      expect(missingMmproj.error).toBe(
        `No mmproj sibling found for ${TARGET_REL}; vision bench requires a multimodal projector`,
      );
    }
    expect(unexplainedRuns).toBe(0);

    writeFileSync(fixture.mmprojPath, "");
    const failureLines = Array.from(
      { length: 25 },
      (_, index) => `failure line ${String(index + 1).padStart(2, "0")}`,
    );
    const failingRun: RunCli = () =>
      Promise.resolve({ code: 2, stdout: "", stderr: failureLines.join("\n") });
    expect(S).toContain("`llama-mtmd-cli failed (code=<n>)`");
    expect(S).toContain("last 20");
    const failedCli = await benchVision({
      target: TARGET_REL,
      runCli: failingRun,
      resolved,
    });
    expect("error" in failedCli).toBe(true);
    if ("error" in failedCli) {
      expect(failedCli.error).toContain("(code=2)");
      for (const line of failureLines.slice(5)) {
        expect(failedCli.error).toContain(line);
      }
      expect(failedCli.error).not.toContain("failure line 01");
    }

    const unparsableRun: RunCli = () => Promise.resolve({ code: 0, stdout: "", stderr: "" });
    expect(S).toContain("`Failed to parse timing from llama-mtmd-cli output`");
    const unparsable = await benchVision({
      target: TARGET_REL,
      runCli: unparsableRun,
      resolved,
    });
    expect("error" in unparsable).toBe(true);
    if ("error" in unparsable) {
      expect(unparsable.error).toBe("Failed to parse timing from llama-mtmd-cli output");
    }
    const visionFile = join(temp.runtimeDir, "bench-vision.tsv");
    expect(existsSync(visionFile)).toBe(false);

    expect(S).toContain("`bench-assets/reference-1x1.png`");
    let capturedArgs: string[] = [];
    const successfulRun: RunCli = (_bin, args) => {
      capturedArgs = args;
      return Promise.resolve({ code: 0, stdout: "", stderr: MTMD_STDERR });
    };
    const success = await benchVision({
      target: TARGET_REL,
      runCli: successfulRun,
      resolved,
    });
    if ("error" in success) throw new Error(`unexpected benchVision error: ${success.error}`);

    expect(success.mmproj).toBe(fixture.mmprojPath);
    expect(success.image.startsWith(resolved.LOCAL_AI_RUNTIME_DIR)).toBe(true);
    expect(success.image.endsWith(join("bench-assets", "reference-1x1.png"))).toBe(true);
    expectArgPair(capturedArgs, "-p", "Describe the image in one sentence.");
    expectArgPair(capturedArgs, "-n", "32");
    expectArgPair(capturedArgs, "-ngl", "999");
    expectArgPair(capturedArgs, "--mmproj", fixture.mmprojPath);
    expectArgPair(capturedArgs, "--image", success.image);
    expect(capturedArgs).toContain("--no-warmup");

    const firstBody = readFileSync(visionFile, "utf8");
    const firstLines = firstBody.trim().split("\n");
    expect(firstLines).toHaveLength(1);
    expect(firstLines[0]?.split("\t") ?? []).toHaveLength(9);
    expect(existsSync(join(temp.runtimeDir, "llama-bench-history.tsv"))).toBe(false);

    const otherCtx = resolved.LLAMA_CPP_GEMMA_CTX_SIZE === "8192" ? "4096" : "8192";
    const secondResolved = { ...resolved, LLAMA_CPP_GEMMA_CTX_SIZE: otherCtx };
    const second = await benchVision({
      target: TARGET_REL,
      runCli: successfulRun,
      resolved: secondResolved,
    });
    if ("error" in second) throw new Error(`unexpected benchVision error: ${second.error}`);
    const secondLines = readFileSync(visionFile, "utf8").trim().split("\n");
    expect(secondLines).toHaveLength(1);
    expect(secondLines[0]?.split("\t")[2]).toBe(otherCtx);

    const missingImage = join(temp.devStorage, "missing-image.png");
    const envWithMissingImage: NodeJS.ProcessEnv = {
      ...fixture.env,
      LOCAL_AI_BENCH_IMAGE: missingImage,
    };
    expect(S).toContain("`LOCAL_AI_BENCH_IMAGE=<path>: file not found`");
    const missingOverride = await benchVision({
      target: TARGET_REL,
      runCli: successfulRun,
      resolved: resolveEnv(envWithMissingImage),
    });
    expect("error" in missingOverride).toBe(true);
    if ("error" in missingOverride) {
      expect(missingOverride.error).toBe(`LOCAL_AI_BENCH_IMAGE=${missingImage}: file not found`);
    }
  });

  test("(6) remote dispatch", () => {
    expectDocNeedles([
      "`--node`",
      "`benchVisionRun`",
      "`bench vision: remote call to '<node>' failed: <message>`",
      "remote failures (refusal or core error) print on stderr and exit 1 with no JSON even under `--json`",
    ]);

    expect(BENCH).toContain(
      "bench vision: remote call to '${getGlobals().nodeName ?? \"\"}' failed: ${(err as Error).message}",
    );

    const start = ROUTER.indexOf("  benchVisionRun: t.procedure");
    expect(start, "benchVisionRun procedure").toBeGreaterThanOrEqual(0);
    const end = ROUTER.indexOf("\n  pullCandidate:", start);
    const procedure = ROUTER.slice(start, end === -1 ? undefined : end);
    expect(procedure).toContain("const refusal = benchLaunchRefusal(input.target);");
    expect(procedure).toContain('if ("error" in result) throw new Error(result.error);');
    expect(procedure).toContain('emit({ type: "done-vision", result });');
  });

  test("(7) compare linkage", () => {
    expectDocNeedles([
      "`findLatestVision`",
      "`vision=`",
      "a record from an older build does not show in bench compare after a rebuild",
    ]);

    expect(STORE).toContain(
      "row.machine === key.machine && row.rel === key.rel && row.build === key.build",
    );
    expect(COMPARE).toContain("findLatestVision(vision, { machine, rel, build })");
  });

  test("(8) cited paths", () => {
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
      "packages/core/src/bench/compare.ts",
      "packages/core/src/bench/runner.ts",
      "packages/core/src/bench/store.ts",
      "packages/core/src/mmproj.ts",
      "packages/core/src/target.ts",
      "packages/remote/src/router.ts",
    ]);
    for (const path of paths) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(pinned.has(path), path).toBe(true);
    }
  });
});
