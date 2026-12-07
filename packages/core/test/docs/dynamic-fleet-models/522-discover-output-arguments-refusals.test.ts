// Part of #522: llamactl discover output, arguments and refusals
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { discover, filterMatches, fitScore, profileForDiscovery } from "../../../src/discovery.js";
import { existsSync } from "../../../src/safe-fs.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Reading `llamactl discover` output, arguments and refusals$/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

const cliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/discover.ts"));
const envSrc = readOrEmpty(join(REPO, "packages/core/src/env.ts"));
const discoverySrc = readOrEmpty(join(REPO, "packages/core/src/discovery.ts"));

const CITED_PATHS = [
  "packages/cli/src/commands/discover.ts",
  "packages/core/src/discovery.ts",
  "packages/core/src/hf.ts",
  "packages/core/src/env.ts",
  "packages/core/src/catalog.ts",
  "packages/core/src/workloadRuntime.ts",
  "packages/cli/src/dispatcher.ts",
  "packages/remote/src/router.ts",
  "packages/cli/test/discover-qualification.test.ts",
  "packages/cli/test/discover-recommendations-cli.test.ts",
];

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

describe("#522 llamactl discover output, arguments and refusals", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let env: NodeJS.ProcessEnv;
  let savedSource: string | undefined;

  beforeEach(() => {
    temp = makeTempRuntime();
    env = envForTemp(temp);
    savedSource = process.env["LOCAL_AI_RECOMMENDATIONS_SOURCE"];
    Reflect.deleteProperty(process.env, "LOCAL_AI_RECOMMENDATIONS_SOURCE");
  });

  afterEach(() => {
    if (savedSource === undefined) {
      Reflect.deleteProperty(process.env, "LOCAL_AI_RECOMMENDATIONS_SOURCE");
    } else {
      process.env["LOCAL_AI_RECOMMENDATIONS_SOURCE"] = savedSource;
    }
    temp.cleanup();
  });

  test("D1: section placement sits between recommendations output and the vision runbook", () => {
    const s = section();
    expect(s).not.toBe("");

    const headingAt = doc.indexOf("### Reading `llamactl discover` output, arguments and refusals");
    expect(headingAt, "after recommendations output").toBeGreaterThan(
      doc.indexOf("### Reading `llamactl recommendations` output"),
    );
    expect(headingAt, "before the promote-fastest-vision runbook").toBeLessThan(
      doc.indexOf("### Running the promote-fastest-vision-model runbook"),
    );
  });

  test("D2: every cited path exists and no file:line citations appear", () => {
    const s = section();

    for (const path of CITED_PATHS) {
      expect(s, path).toContain(`\`${path}\``);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    expect(/\.ts:\d/.test(s), "no file:line citations").toBe(false);
  });

  test("D3: arguments are documented and pinned in source", () => {
    const s = section();

    expectNeedles(s, [
      "Part of #522.",
      "`llamactl discover [filter] [profile] [limit]`",
      "`-h` or `--help` anywhere",
      "defaults to `other`",
      "there is no `--json`",
      "`Number.parseInt`",
      "later arguments are ignored",
    ]);

    expectNeedles(cliSrc, [
      'args.includes("-h") || args.includes("--help")',
      'const filter = args[0] ?? "other";',
      "const requestedProfile = args[1];",
      "Number.parseInt(limitArg, 10)",
    ]);
  });

  test("D4: filters and profile selection match the documented behaviour", () => {
    const s = section();

    expect(filterMatches("all", "general", "a/b", "poor")).toBe(true);
    expect(filterMatches("", "general", "a/b", "poor")).toBe(true);
    expect(filterMatches("fits-48g", "general", "a/b", "good")).toBe(true);
    expect(filterMatches("fits-48g", "general", "a/b", "excellent")).toBe(true);
    expect(filterMatches("fits-48g", "general", "a/b", "fair")).toBe(false);
    expect(filterMatches("fits-48g", "general", "a/b", "poor")).toBe(false);
    expect(filterMatches("fits-48g", "general", "a/b", "unknown")).toBe(false);
    expect(filterMatches("reasoning", "reasoning", "a/b", "poor")).toBe(true);
    expect(filterMatches("reasoning", "general", "a/b", "poor")).toBe(false);
    expect(filterMatches("qwen3", "general", "unsloth/Qwen3.6-27B-GGUF", "poor")).toBe(true);
    expect(filterMatches("--json", "general", "unsloth/Foo-GGUF", "good")).toBe(false);

    env["LLAMA_CPP_MACHINE_PROFILE"] = "balanced";
    expect(profileForDiscovery("fits-16g", "large-128g", env)).toBe("mac-mini-16g");
    expect(profileForDiscovery("fits-32g", "large-128g", env)).toBe("balanced");
    expect(profileForDiscovery("fits-48g", "large-128g", env)).toBe("macbook-pro-48g");
    expect(profileForDiscovery("fits-128g", "large-128g", env)).toBe("large-128g");
    expect(profileForDiscovery("other", "current", env)).toBe("balanced");
    expect(profileForDiscovery("other", undefined, env)).toBe("balanced");
    expect(profileForDiscovery("other", "", env)).toBe("balanced");
    expect(profileForDiscovery("other", "no-such-profile", env)).toBe("macbook-pro-48g");
    expect(profileForDiscovery("other", "mini", env)).toBe("mac-mini-16g");

    expectNeedles(s, [
      "`all`",
      "`other`",
      "`new`",
      "`curated`",
      "`known`",
      "`reasoning`",
      "`multimodal`",
      "`general`",
      "`fits-16g`",
      "`fits-32g`",
      "`fits-48g`",
      "`fits-128g`",
      "`excellent`",
      "`good`",
      "falls back to `macbook-pro-48g`",
    ]);
  });

  test("D5: discovery defaults are documented and pinned in env.ts", () => {
    const s = section();

    expectNeedles(s, [
      "LOCAL_AI_DISCOVERY_LIMIT",
      "LOCAL_AI_DISCOVERY_AUTHOR",
      "LOCAL_AI_DISCOVERY_SEARCH",
      "`unsloth`",
      "`GGUF`",
      "24",
    ]);

    expectNeedles(envSrc, [
      'pick(env["LOCAL_AI_DISCOVERY_AUTHOR"], "unsloth")',
      'pick(env["LOCAL_AI_DISCOVERY_LIMIT"], "24")',
      'pick(env["LOCAL_AI_DISCOVERY_SEARCH"], "GGUF")',
    ]);
  });

  test("D6: the feed-off refusal is documented and pinned in source", async () => {
    const s = section();

    expectNeedles(s, [
      "Unable to fetch Hugging Face discovery feed",
      "exits 1",
      "LOCAL_AI_RECOMMENDATIONS_SOURCE",
      "off",
      "none",
      "local",
      "false",
      "FALSE",
      "0",
    ]);

    env["LOCAL_AI_RECOMMENDATIONS_SOURCE"] = "off";
    expect(await discover({}, env)).toBeNull();

    expect(cliSrc).toContain('"Unable to fetch Hugging Face discovery feed\\n"');
  });

  test("D7: the row output form and sort order are documented and pinned", () => {
    const s = section();

    expect(fitScore("excellent")).toBeGreaterThan(fitScore("good"));
    expect(fitScore("good")).toBeGreaterThan(fitScore("fair"));
    expect(fitScore("fair")).toBeGreaterThan(fitScore("poor"));
    expect(fitScore("poor")).toBeGreaterThan(fitScore("unknown"));

    expectNeedles(s, [
      "filter=<filter> profile=<profile> author=<author> limit=<limit>",
      "no-discovery-results",
      "status=",
      "quant=",
      "size=",
      "vision=",
      "repo=",
      "file=<file> downloads=<downloads> likes=<likes> updated=<updated> task=<task> rel=<rel>",
      "try: llama-candidate-test <repo>",
      "curated",
      "family-known",
      "new",
      "ready",
      "needs-mmproj",
      "text",
      "n/a",
      "13 spaces",
      "11",
      "10",
      "6",
      "fit score",
      "downloads",
      "repo",
    ]);
    expectAscending(s, ["fit score", "downloads", "repo"]);
    expectNeedles(s, [
      "(excellent > good > fair > poor > unknown)",
      "then by downloads descending",
      "then by repo ascending",
    ]);

    expectNeedles(discoverySrc, [
      "if (b.fitScore !== a.fitScore) return b.fitScore - a.fitScore;",
      "if (b.downloads !== a.downloads) return b.downloads - a.downloads;",
      "return a.repo.localeCompare(b.repo);",
    ]);

    expectNeedles(cliSrc, [
      "padRight(row.class, 11)",
      "padRight(row.fit, 10)",
      "padRight(row.catalogStatus, 11)",
      "padRight(row.quant, 6)",
      "padRight(row.estimatedSize, 10)",
      "padRight(row.visionStatus, 11)",
      '"  no-discovery-results\\n"',
      "`             file=${row.file} downloads=",
      "`             try: llama-candidate-test ${row.repo}\\n`",
    ]);
  });

  test("D8: qualification suffix and --node behaviour are documented", () => {
    const s = section();

    expectNeedles(s, [
      "qualification=<stage>",
      "`catalogQualificationStages`",
      "`experimental`",
      "`degraded`",
      "signal only",
      "`discover` procedure",
      "not annotated",
    ]);

    expectNeedles(cliSrc, ["isLocalDispatch()", "getNodeClient().discover.query"]);
  });
});
