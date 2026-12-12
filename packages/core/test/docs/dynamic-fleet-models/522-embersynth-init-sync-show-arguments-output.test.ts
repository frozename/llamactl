// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Arguments, output and refusals of embersynth init, sync and show$/) ?? "",
);
const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/embersynth.ts"));
const common = enclosingBody(cli, "function parseCommonOpts(");
const initBody = enclosingBody(cli, "async function runInit(");
const syncBody = enclosingBody(cli, "async function runSync(");
const showBody = enclosingBody(cli, "async function runShow(");
const dispatch = enclosingBody(cli, "export async function runEmbersynth(");
const remote = readOrEmpty(join(REPO, "packages/remote/src/config/embersynth.ts"));
const gen = enclosingBody(remote, "export function generateEmbersynthConfig(");
const agents = enclosingBody(remote, "function collectAgentEmbersynthNodes(");
const sirius = enclosingBody(remote, "function collectSiriusEmbersynthNodes(");
const load = enclosingBody(remote, "export function loadEmbersynthConfig(");
const save = enclosingBody(remote, "export function saveEmbersynthConfig(");
const schemaSrc = readOrEmpty(join(REPO, "packages/core/src/config/schema.ts"));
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

describe("#522 embersynth init sync show arguments output and refusals", () => {
  test("E1: section placement is after promote-private arguments and before demotion", () => {
    const headingAt = doc.indexOf(
      "### Arguments, output and refusals of embersynth init, sync and show",
    );
    const promotePrivateAt = doc.indexOf(
      "### Arguments, output and refusals of embersynth promote-private",
    );
    const demotionAt = doc.indexOf("### Demotion");

    expect(promotePrivateAt, "promote-private arguments heading").toBeGreaterThan(-1);
    expect(demotionAt, "demotion heading").toBeGreaterThan(-1);
    expect(headingAt, "section heading").toBeGreaterThan(-1);
    expect(headingAt, "section after promote-private arguments").toBeGreaterThan(promotePrivateAt);
    expect(headingAt, "section before demotion").toBeLessThan(demotionAt);
  });

  test("E2: shared argument parsing is implemented and documented", () => {
    for (const needle of [
      'a === "--path"',
      "if (!next)",
      'a === "--help" || a === "-h"',
      "rest.push(required(a))",
    ]) {
      expect(common, needle).toContain(needle);
    }
    expect(common, "no --path=<file> form").not.toContain('"--path="');
    for (const [label, body] of [
      ["init", initBody],
      ["sync", syncBody],
      ["show", showBody],
    ] as const) {
      expect(body, `${label} does not consume positionals`).not.toContain("rest");
    }

    for (const sentence of [
      "`llamactl embersynth init [--path <file>]`",
      "`llamactl embersynth sync [--path <file>]`",
      "`llamactl embersynth show [--path <file>]`",
      "`--path` with no value or an empty value refuses with `--path requires a value` and exits 1",
      "`--path` takes the next token as its value even when it starts with `--`, so `--path --help` uses a file named `--help` in the current directory, and `init` and `sync` write it",
      "`-h` or `--help` prints the usage on stdout and exits 0 before any file is read or written",
      "Every other token is ignored, including positionals, `--json` and `--path=<file>`, so `llamactl embersynth sync --path=<file>` rewrites the default file, not `<file>`.",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("E3: subcommand dispatch and the help refusal are implemented and documented", () => {
    expect(dispatch).toContain('!sub || sub === "--help" || sub === "-h"');
    expect(cli).toContain("unknown embersynth subcommand: ${sub}\\n\\n${USAGE}");

    expect(section).toContain("`unknown embersynth subcommand: <subcommand>`");
    expect(section).toContain("so `llamactl embersynth help` exits 1");
  });

  test("E4: init refusal, output and write order are implemented and documented", () => {
    for (const needle of [
      "already exists. Use \\`llamactl embersynth sync\\` to refresh nodes while preserving profiles.\\n",
      "`wrote ${path}\\n`",
      "`  nodes: ${String(cfg.nodes.length)}\\n`",
      "`  profiles: ${String(cfg.profiles.length)}\\n`",
      '`  synthetic models: ${synthList.join(", ") || "(none)"}\\n`',
      "start embersynth with \\`--config ${path}\\`.\\n",
    ]) {
      expect(initBody, needle).toContain(needle);
    }
    const writeOrder = [
      "loadEmbersynthConfig(path)",
      "generateEmbersynthConfig()",
      "saveEmbersynthConfig(cfg, path)",
    ] as const;
    const indexes = writeOrder.map((needle) => {
      expect(initBody, needle).toContain(needle);
      return initBody.indexOf(needle);
    });
    expectStrictlyIncreasing(indexes, "init write");

    for (const sentence of [
      "``<path> already exists. Use `llamactl embersynth sync` to refresh nodes while preserving profiles.``",
      "`wrote <path>`",
      "`nodes: <n>`",
      "`profiles: <n>`",
      "`synthetic models: <ids>`",
      "`(none)`",
      "start embersynth with `--config <path>`.",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("E5: sync never refuses a missing file and its output is documented", () => {
    expect(syncBody, "sync has no missing-file refusal").not.toContain("does not exist");
    expect(syncBody, "sync has no refusal exit").not.toContain("return 1");
    for (const needle of [
      "`synced ${path}\\n`",
      "`  nodes: ${String(next.nodes.length)}\\n`",
      "`  profiles: ${String(next.profiles.length)} (preserved)\\n`",
    ]) {
      expect(syncBody, needle).toContain(needle);
    }

    expect(section).toContain(
      "`sync` never refuses a missing file: it writes a new one with the default profiles and still prints `profiles: <n> (preserved)`",
    );
    expect(section).toContain("`synced <path>`");
  });

  test("E6: the state sync preserves is implemented and documented", () => {
    for (const needle of [
      "existingProfiles && existingProfiles.length > 0",
      "Object.keys(opts.existing.syntheticModels).length > 0",
      "opts?.existing?.server ??",
      "opts?.existing?.policy ??",
    ]) {
      expect(gen, needle).toContain(needle);
    }

    for (const sentence of [
      "`sync` keeps `profiles:` only when the file's list is non-empty",
      "`syntheticModels:` only when its map is non-empty",
      "`server:` and `policy:`",
      "The `nodes:` block is regenerated whole, so hand edits to nodes are lost",
      "so `sync` never adds a missing `private-first` profile to a non-empty `profiles:` list, and never adds the `private` preferred tag to a kept `private-first` profile",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("E7: generated agent and provider nodes are implemented and documented", () => {
    for (const needle of [
      "n.endpoint === LOCAL_NODE_ENDPOINT",
      "if (!user) continue;",
      "resolveToken(user, env)",
    ]) {
      expect(agents, needle).toContain(needle);
    }
    expect(schemaSrc).toContain('LOCAL_NODE_ENDPOINT = "inproc://local"');
    expect(remote).toContain('tags: ["llamactl", "agent", "local", "private"]');
    expect(remote).toContain('tags: ["cloud", providerKind]');
    expect(sirius).toContain("if (!baseUrl) continue;");

    for (const sentence of [
      "`agent-<name>`",
      "`provider-<name>`",
      "`inproc://local`",
      "so a kubeconfig whose only agent is the fresh `local` node gets no agent node, and re-running `sync` never clears the promote-private refusal about no `private`-tagged node",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("E8: show output and config persistence are implemented and documented", () => {
    expect(showBody).toContain(
      "${path} does not exist. Run \\`llamactl embersynth init\\` first.\\n",
    );
    expect(showBody).toContain("JSON.stringify(existing, null, 2)");
    expect(load).toContain("EmbersynthConfigSchema.parse(");
    expect(save).toContain("mkdirSync(dirname(path), { recursive: true })");

    for (const sentence of [
      "``<path> does not exist. Run `llamactl embersynth init` first.``",
      "`show` prints the parsed config as two-space-indented JSON, not the YAML text",
      "with schema defaults filled in",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("E9: node-local behavior and ignored global flags are implemented and documented", () => {
    for (const needle of [
      '"--node": "nodeName"',
      '"-n": "nodeName"',
      '"--context": "contextName"',
      '"--cluster-config": "configPath"',
    ]) {
      expect(dispatcherSrc, needle).toContain(needle);
    }
    for (const needle of ["getNodeClient", "remote call", "contextName", "configPath"]) {
      expect(cli, needle).not.toContain(needle);
    }
    expect(gen).toContain("opts?.cfg ?? loadConfig()");
    expect(gen).toContain("c.name === cfg.currentContext");

    for (const sentence of [
      "`extractGlobalFlags`",
      "so `init`, `sync` and `show` always read and write this machine's files",
      "`--context` and `--cluster-config` are also removed and ignored: generation calls `loadConfig()` with no path and uses the kubeconfig's `currentContext`",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("E10: cross-reference and repository citations are precise", () => {
    expect(section).toContain(
      "`init` and `sync` add the final `qualification=degraded` line described in Qualification and promotion after the summary.",
    );
    expect(section).not.toContain("serves <modelId> at priority <priority>");
    expect(/\.ts:\d/.test(section), "no file:line citations").toBe(false);

    const cited = [
      ...new Set(
        [...section.matchAll(/`((?:packages|docs)\/[^`]+?\.(?:ts|md))`/g)]
          .map((match) => match[1])
          .filter((path): path is string => path !== undefined),
      ),
    ];
    for (const path of cited) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
    for (const path of [
      "packages/cli/src/commands/embersynth.ts",
      "packages/remote/src/config/embersynth.ts",
      "packages/core/src/config/schema.ts",
      "packages/cli/src/dispatcher.ts",
      "packages/cli/test/embersynth-cli.test.ts",
    ]) {
      expect(section, path).toContain(`\`${path}\``);
    }
  });
});
