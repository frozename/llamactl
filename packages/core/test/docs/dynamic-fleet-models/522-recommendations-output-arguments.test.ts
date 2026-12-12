// Part of #522: llamactl recommendations output and arguments
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { resolveEnv } from "../../../src/env.js";
import { hfEnabled, summaryForRel } from "../../../src/hf.js";
import { writePresetOverride } from "../../../src/presets.js";
import { normalizeProfile, resolveProfile } from "../../../src/profile.js";
import { expandRequestedProfile, recommendationsForProfile } from "../../../src/recommendations.js";
import { existsSync } from "../../../src/safe-fs.js";
import { MACHINE_PROFILES } from "../../../src/types.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Reading `llamactl recommendations` output$/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

const cliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/recommendations.ts"));
const dispSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const coreSrc = readOrEmpty(join(REPO, "packages/core/src/recommendations.ts"));
const profSrc = readOrEmpty(join(REPO, "packages/core/src/profile.ts"));
const hfSrc = readOrEmpty(join(REPO, "packages/core/src/hf.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));

const QUAL_OVERRIDES_ENV = "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE";
const CUSTOM_REL = "Custom-GGUF/custom-Q4_K_M.gguf";
const CATALOG_REL_WITH_REPO = "gemma-4-26B-A4B-it-GGUF/gemma-4-26B-A4B-it-UD-Q4_K_XL.gguf";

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

function rowForTarget(
  rows: ReturnType<typeof recommendationsForProfile>,
  target: string,
): ReturnType<typeof recommendationsForProfile>[number] {
  const row = rows.find((candidate) => candidate.target === target);
  expect(row, `row ${target}`).toBeDefined();
  return row!;
}

describe("#522 llamactl recommendations output and arguments", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let env: NodeJS.ProcessEnv;
  let savedQualificationOverridesFile: string | undefined;

  beforeEach(() => {
    temp = makeTempRuntime();
    env = envForTemp(temp);
    env["HOME"] = temp.devStorage;
    env["LOCAL_AI_RECOMMENDATIONS_SOURCE"] = "off";
    savedQualificationOverridesFile = process.env[QUAL_OVERRIDES_ENV];
    Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
  });

  afterEach(() => {
    if (savedQualificationOverridesFile === undefined) {
      Reflect.deleteProperty(process.env, QUAL_OVERRIDES_ENV);
    } else {
      process.env[QUAL_OVERRIDES_ENV] = savedQualificationOverridesFile;
    }
    temp.cleanup();
  });

  test("T1: section placement keeps the qualification cross-reference", () => {
    const s = section();
    expect(s).not.toBe("");

    const headingAt = doc.indexOf("### Reading `llamactl recommendations` output");
    expect(headingAt, "after qualification evidence").toBeGreaterThan(
      doc.indexOf("`llamactl qualification evidence --db"),
    );
    expect(headingAt, "before bench qualification output").toBeLessThan(
      doc.indexOf("### Reading the qualification flag in bench show, history and compare"),
    );

    const qualification = flat(sectionBody(/^## Qualification and promotion/) ?? "");
    expect(qualification).toContain("`recommendationsForProfile` sets `qualificationStage`");
  });

  test("T2: arguments and profile expansion are documented", () => {
    const s = section();

    env["LLAMA_CPP_MACHINE_PROFILE"] = "balanced";
    expect(expandRequestedProfile("all", env)).toEqual([...MACHINE_PROFILES]);
    expect([...MACHINE_PROFILES]).toEqual([
      "mac-mini-16g",
      "balanced",
      "macbook-pro-48g",
      "large-128g",
      "small-16g",
      "standard-48g",
      "large-64g",
      "large-96g",
    ]);
    for (const requested of [undefined, "", "current"]) {
      expect(expandRequestedProfile(requested, env)).toEqual(["balanced"]);
    }
    expect(expandRequestedProfile("mini", env)).toEqual(["mac-mini-16g"]);
    expect(expandRequestedProfile("128g", env)).toEqual(["large-128g"]);
    expect(expandRequestedProfile("no-such-profile", env)).toEqual(["balanced"]);

    env["LLAMA_CPP_MACHINE_PROFILE"] = "bogus";
    const hardwareProfile = resolveProfile(env);
    expect(normalizeProfile(hardwareProfile)).toBe(hardwareProfile);
    expect(expandRequestedProfile("current", env)).toEqual([hardwareProfile]);
    expect(expandRequestedProfile("no-such-profile", env)).toEqual([hardwareProfile]);

    expect(cliSrc).toContain('args.includes("-h") || args.includes("--help")');
    expect(cliSrc).toContain('args[0] ?? "current"');
    const resolveProfileBody = enclosingBody(profSrc, "export function resolveProfile(");
    expect(resolveProfileBody).toContain('normalizeProfile(env["LLAMA_CPP_MACHINE_PROFILE"])');
    expect(resolveProfileBody).toContain("profileFromMemory(detectMemoryBytes())");

    expectNeedles(s, [
      "`llamactl recommendations [current|all|<profile>]`",
      "`-h`",
      "`--help`",
      "exits 0",
      "`current`",
      "`all`",
      "`normalizeProfile`",
      "`resolveProfile`",
      "`profileFromMemory`",
      "`packages/core/src/profile.ts`",
      "when `LLAMA_CPP_MACHINE_PROFILE` is unset or does not normalize, the active profile is detected from installed memory",
      "an unrecognized profile name is not refused and falls back to the active profile",
    ]);
    expectAscending(s, ["mac-mini-16g", "balanced", "macbook-pro-48g", "large-128g"]);
    expect(s).not.toContain("or `macbook-pro-48g` when");
  });

  test("T3: block and row layout are documented", () => {
    const s = section();

    expect(recommendationsForProfile("balanced", env).map((row) => row.target)).toEqual([
      "best",
      "vision",
      "balanced",
      "fast",
      "qwen",
      "qwen27",
    ]);

    expect(cliSrc).toContain("process.stdout.write(`profile=${profile}\\n`)");
    for (const pin of [
      "padRight(row.target, 9)",
      "padRight(row.label, 24)",
      "padRight(row.class, 11)",
      "padRight(row.scope, 16)",
      "padRight(row.quant, 6)",
      "padRight(row.ctx, 6)",
    ]) {
      expect(cliSrc, pin).toContain(pin);
    }
    expect(cliSrc).toContain("             hf=");
    expect(/`( *)hf=/.exec(cliSrc)?.[1]?.length, "hf= indent in source").toBe(13);
    expect(cliSrc).toContain('process.stdout.write("\\n")');

    expectNeedles(s, [
      "profile=<profile>",
      "class=<class> scope=<scope> quant=<quant> ctx=<ctx> model=<rel>",
      "target width 9",
      "label width 24",
      "class width 11",
      "scope width 16",
      "quant width 6",
      "ctx width 6",
      "padding never truncates",
      "hf=",
      "a blank line after each profile block",
      "an `hf=` line is indented 13 spaces",
    ]);
    expect(coreSrc).toContain(
      'const PRESET_TARGETS: readonly PresetName[] = ["best", "vision", "balanced", "fast"];',
    );
    expect(coreSrc).toContain(
      'const TARGET_ORDER: readonly string[] = [...PRESET_TARGETS, "qwen", "qwen27"];',
    );
    expect(coreSrc).toContain("for (const target of TARGET_ORDER)");
    expect(s).toContain(
      "one row per slot in the order `best`, `vision`, `balanced`, `fast`, `qwen`, `qwen27`, then",
    );
  });

  test("T4: off-catalog rows are documented", () => {
    const s = section();

    writePresetOverride("balanced", "fast", CUSTOM_REL, env);
    const fast = rowForTarget(recommendationsForProfile("balanced", env), "fast");
    expect(fast.label).toBe("custom-Q4_K_M.gguf");
    expect(fast.class).toBe("custom");
    expect(fast.family).toBe("custom");
    expect(fast.scope).toBe("fast");
    expect(fast.promoted).toBe("file");

    expectNeedles(s, [
      "class=custom",
      "the label is the file basename",
      "the scope is the slot name",
    ]);
  });

  test("T5: per-profile ctx tables are documented", () => {
    const s = section();

    for (const [profile, ctx] of [
      ["mac-mini-16g", "16384"],
      ["balanced", "32768"],
      ["macbook-pro-48g", "65536"],
      ["large-128g", "131072"],
    ] as const) {
      expect(rowForTarget(recommendationsForProfile(profile, env), "qwen").ctx).toBe(ctx);
    }

    expectNeedles(coreSrc, [
      "GEMMA_CTX_BY_PROFILE",
      "QWEN_CTX_BY_PROFILE",
      "16384",
      "24576",
      "32768",
      "65536",
      "131072",
    ]);

    expectNeedles(s, [
      "Qwen3.6-35B-A3B-GGUF/",
      "Qwen3.5-27B-GGUF/",
      "16384",
      "24576",
      "32768",
      "65536",
      "131072",
      "ctx is the per-profile table value and is not read from the environment",
    ]);
  });

  test("T6: hf line behaviour is documented", async () => {
    const s = section();

    for (const value of ["off", "none", "local", "false", "FALSE", "0"] as const) {
      expect(hfEnabled({ LOCAL_AI_RECOMMENDATIONS_SOURCE: value })).toBe(false);
    }
    expect(hfEnabled({})).toBe(true);

    const resolved = resolveEnv(env);
    expect(await summaryForRel(CATALOG_REL_WITH_REPO, resolved, env)).toBeNull();
    expect(await summaryForRel(CUSTOM_REL, resolved, env)).toBeNull();

    const enabledBody = enclosingBody(hfSrc, "export function hfEnabled(");
    for (const pin of ['"off"', '"none"', '"local"', '"false"', '"FALSE"', '"0"']) {
      expect(enabledBody, pin).toContain(pin);
    }
    const summaryBody = enclosingBody(hfSrc, "export async function summaryForRel(");
    expect(summaryBody).toContain("if (!repo) return null;");
    expect(summaryBody).toContain("if (!info) return null;");
    expect(hfSrc).toContain("LOCAL_AI_HF_CACHE_TTL_SECONDS");
    expect(hfSrc).toContain("repo=${repo} downloads=");

    expectNeedles(s, [
      "LOCAL_AI_RECOMMENDATIONS_SOURCE",
      "off",
      "none",
      "local",
      "false",
      "FALSE",
      "0",
      "LOCAL_AI_HF_CACHE_TTL_SECONDS",
      "hf=repo=<repo> downloads=<downloads> likes=<likes> updated=<updated> task=<task> file=<file>",
      "n/a",
      "no `hf=` line prints when the rel has no catalog repo (an off-catalog rel), or when the lookup is disabled or nothing was fetched or cached",
    ]);
  });

  test("T7: remote path resolution is documented", () => {
    const s = section();

    expect(routerSrc).toContain(
      'recommendations: t.procedure.input(z.string().default("current"))',
    );
    expect(cliSrc).toContain("if (!isLocalDispatch())");
    expect(dispSrc).toContain('return ctx?.defaultNode ?? "local";');
    const isLocalBody = enclosingBody(dispSrc, "export function isLocalDispatch(");
    expect(isLocalBody).toContain('if (!ctx) return name === "local";');
    expect(isLocalBody).toContain('if (!node) return name === "local";');
    expect(isLocalBody).toContain("return node.endpoint === LOCAL_NODE_ENDPOINT;");

    expect(s).not.toContain("effective node is not `local`");
    expectNeedles(s, [
      "`--node`",
      "`defaultNode`",
      "`recommendations` procedure",
      "`packages/remote/src/router.ts`",
      "when the effective node is not a local node, queries the `recommendations` procedure",
      "the agent path runs whenever the effective node is not a local node, whether from an explicit `--node` or from the current context's `defaultNode`",
      "A node counts as local when the current context's cluster lists it with an endpoint equal to `LOCAL_NODE_ENDPOINT`, or, when the context or cluster does not list it, when it is named `local`",
      "a node named anything else whose endpoint is `LOCAL_NODE_ENDPOINT` stays on the local path",
      "`current`, the fallback, the presets and the HF lookup then resolve on that node",
    ]);
  });

  test("T8: every cited TypeScript path exists", () => {
    const s = section();

    for (const path of [
      "packages/cli/src/commands/recommendations.ts",
      "packages/cli/src/dispatcher.ts",
      "packages/core/src/recommendations.ts",
      "packages/core/src/hf.ts",
      "packages/core/src/profile.ts",
      "packages/remote/src/router.ts",
    ]) {
      expect(s, path).toContain(path);
    }

    const matches = [...s.matchAll(/`(packages\/[^`]+\.ts)`/g)];
    expect(matches.length, "at least the required paths are cited").toBeGreaterThanOrEqual(6);
    for (const match of matches) {
      const path = match[1];
      expect(path, "captured path").toBeDefined();
      if (path !== undefined) {
        expect(existsSync(join(REPO, path)), path).toBe(true);
      }
    }
  });
});
