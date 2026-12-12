// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Arguments, output and refusals of embersynth promote-private$/) ?? "",
);
const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/embersynth.ts"));
const body = enclosingBody(cli, "async function runPromotePrivate(");
const common = enclosingBody(cli, "function parseCommonOpts(");
const remote = readOrEmpty(join(REPO, "packages/remote/src/config/embersynth.ts"));
const stagesBody = enclosingBody(remote, "export function embersynthQualificationStages(");
const schemaSrc = readOrEmpty(join(REPO, "packages/core/src/config/schema.ts"));
const kubeSrc = readOrEmpty(join(REPO, "packages/core/src/config/kubeconfig.ts"));
const dispatcherSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));

function expectStrictlyIncreasing(indexes: readonly number[], label: string): void {
  for (const [i, at] of indexes.entries()) {
    expect(at, `${label} index ${String(i)}`).toBeGreaterThanOrEqual(0);
    const next = indexes[i + 1];
    if (next !== undefined) {
      expect(at, `${label} index ${String(i)} before index ${String(i + 1)}`).toBeLessThan(next);
    }
  }
}

describe("#522 embersynth promote-private arguments output and refusals", () => {
  test("D1: section placement is after server-status qualification and before demotion", () => {
    const headingAt = doc.indexOf(
      "### Arguments, output and refusals of embersynth promote-private",
    );
    const serverStatusAt = doc.indexOf("### Reading the qualification flag in server status");
    const demotionAt = doc.indexOf("### Demotion");
    const qualificationAt = doc.indexOf("## Qualification and promotion");

    expect(headingAt, "section heading").toBeGreaterThanOrEqual(0);
    expect(serverStatusAt, "server-status qualification heading").toBeGreaterThan(qualificationAt);
    expect(demotionAt, "demotion heading").toBeGreaterThan(qualificationAt);
    expect(headingAt, "section after server-status qualification").toBeGreaterThan(serverStatusAt);
    expect(headingAt, "section before demotion").toBeLessThan(demotionAt);
  });

  test("D2: exact operator-facing sentences are documented without file-line citations", () => {
    for (const sentence of [
      "Part of #522.",
      "`llamactl embersynth promote-private <rel> [--path <file>]`",
      "It is read-only: it writes neither `embersynth.yaml` nor the kubeconfig, and it changes no catalog, override or promotion row.",
      "so `llamactl embersynth promote-private --help` exits 1",
      "Only the `--` prefix is checked, so `-h` as the first argument is taken as the rel.",
      "`-h` or `--help` after the rel prints the usage on stdout and exits 0 before any other check, even for an experimental rel.",
      "Every other token is ignored, including a second positional, `--json` and `--path=<file>`, so `--path=<file>` leaves the default path in effect.",
      "The stage check runs before the YAML is read, so an experimental rel is refused even when the file does not exist.",
      "The list is not filtered by rel: the command never checks that a listed node serves `<rel>`, or that `<rel>` is in the catalog or on disk, so a rel with no stage passes every check.",
      "so when the stage map cannot be built neither the experimental refusal nor the degraded line applies, and an experimental rel is reported routable.",
      "so that refusal fires only when a kubeconfig exists and its current cluster has no agent node.",
      "and the command has no remote path, so it always reads this machine's files.",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
    expect(/\.ts:\d/.test(section), "no file:line citations").toBe(false);
  });

  test("D3: refusal strings match the implementation in documented order", () => {
    const pairs = [
      [
        "`embersynth promote-private: <rel> is required`",
        "embersynth promote-private: <rel> is required\\n\\n${USAGE}",
      ],
      ["`--path requires a value`", "--path requires a value\\n"],
      [
        "`embersynth promote-private: model '<rel>' is experimental (#518): experimental models are served only on an exact model pin and never under fusion-private-first`",
        "embersynth promote-private: model '${rel}' is experimental (#518): experimental models are served only on an exact model pin and never under fusion-private-first",
      ],
      [
        "``<path> does not exist. Run `llamactl embersynth init` first.``",
        "${path} does not exist. Run \\`llamactl embersynth init\\` first.",
      ],
      [
        "``private-first profile not found in <path>. Run `llamactl embersynth sync` to seed defaults.``",
        "private-first profile not found in ${path}. Run \\`llamactl embersynth sync\\` to seed defaults.",
      ],
      [
        '``private-first profile is missing the "private" preferred tag. Edit <path> or re-seed with `sync`.``',
        'private-first profile is missing the "private" preferred tag. Edit ${path} or re-seed with \\`sync\\`.',
      ],
      [
        "``no agent nodes registered. Run `llamactl agent init` on a host, then `llamactl node add` to register.``",
        "no agent nodes registered. Run \\`llamactl agent init\\` on a host, then \\`llamactl node add\\` to register.",
      ],
      [
        '``no nodes in <path> carry the "private" tag. Re-run `llamactl embersynth sync` — agent nodes are tagged private by default.``',
        'no nodes in ${path} carry the "private" tag. Re-run \\`llamactl embersynth sync\\` — agent nodes are tagged private by default.',
      ],
    ] as const;

    const docIndexes: number[] = [];
    for (const [docText, srcText] of pairs) {
      expect(section, docText).toContain(docText);
      expect(cli, srcText).toContain(srcText);
      docIndexes.push(section.indexOf(docText));
    }
    expectStrictlyIncreasing(docIndexes, "documented refusal");
  });

  test("D4: promote-private checks run in source order and the doc says so", () => {
    const needles = [
      'rel.startsWith("--")',
      "parseCommonOpts(argv.slice(1))",
      'stage === "experimental"',
      "loadEmbersynthConfig(path)",
      'p.id === "private-first"',
      'preferred.includes("private")',
      'resolveNodeKind(n) === "agent"',
      'n.tags.includes("private")',
    ] as const;
    const indexes = needles.map((needle) => {
      expect(body, needle).toContain(needle);
      return body.indexOf(needle);
    });

    expectStrictlyIncreasing(indexes, "source check");
    expect(section).toContain("in this order");
  });

  test("D5: argument parsing and global-flag boundaries are documented", () => {
    for (const needle of [
      'a === "--path"',
      "if (!next)",
      'a === "--help" || a === "-h"',
      "rest.push(required(a))",
    ]) {
      expect(common, needle).toContain(needle);
    }
    expect(common, "no --path=<file> form").not.toContain('"--path="');
    expect(body, "no --json flag").not.toContain('"--json"');
    expect(dispatcherSrc).toContain('"--node": "nodeName"');

    expect(section).toContain(
      "`--path` with no value or an empty value refuses with `--path requires a value` and exits 1",
    );
    expect(section).toContain("`extractGlobalFlags`");
  });

  test("D6: success output lines match the implementation", () => {
    for (const line of [
      "model '<rel>' is routable under fusion-private-first.",
      "private-first profile: <label> (<tags>)",
      "eligible private-tagged nodes (<n>):",
      "- <id> → <endpoint>",
      'request the model via: POST /v1/chat/completions { "model": "fusion-private-first", ... }',
      "embersynth routes to a private-tagged node first; falls back to others only when no private node is healthy.",
    ]) {
      expect(section, line).toContain(line);
    }

    for (const needle of [
      "model '${rel}' is routable under fusion-private-first.",
      'private-first profile: ${profile.label} (${preferred.join(",")})',
      "eligible private-tagged nodes (${String(privateAgents.length)}):",
      "    - ${n.id} → ${n.endpoint}",
      'request the model via: POST /v1/chat/completions { "model": "fusion-private-first", ... }',
      "embersynth routes to a private-tagged node first; falls back to others only when no private node is healthy.",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("D7: fail-open stage map behavior is implemented and documented", () => {
    expect(stagesBody).toContain("catch");
    expect(stagesBody).toContain("return new Map<string, string>();");
    expect(section).toContain(
      "`embersynthQualificationStages` returns an empty map when `catalogQualificationStages` throws",
    );
  });

  test("D8: fresh kubeconfig local-node behavior is implemented and documented", () => {
    expect(enclosingBody(schemaSrc, "export function freshConfig(")).toContain(
      "nodes: [{ name: LOCAL_NODE_NAME, endpoint: LOCAL_NODE_ENDPOINT }]",
    );
    expect(enclosingBody(schemaSrc, "export function resolveNodeKind(")).toContain(
      'return "agent";',
    );
    expect(enclosingBody(kubeSrc, "export function loadConfig(")).toContain(
      "return freshConfig();",
    );
    expect(section).toContain(
      "`loadConfig` returns `freshConfig`, whose cluster holds the `local` node, an agent",
    );
  });

  test("D9: cited repository paths are exact and exist", () => {
    const expected = [
      "packages/cli/src/commands/embersynth.ts",
      "packages/remote/src/config/embersynth.ts",
      "packages/cli/src/dispatcher.ts",
      "packages/core/src/config/kubeconfig.ts",
      "packages/core/src/config/schema.ts",
      "packages/cli/test/embersynth-cli.test.ts",
    ];
    const cited = [
      ...new Set(
        [...section.matchAll(/`(packages\/[^`]+)`/g)]
          .map((match) => match[1])
          .filter((path): path is string => path !== undefined),
      ),
    ].sort();

    expect(cited).toEqual([...expected].sort());
    for (const path of expected) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });
});
