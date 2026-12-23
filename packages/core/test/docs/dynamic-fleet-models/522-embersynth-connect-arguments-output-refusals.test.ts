// Part of #522
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const section = flat(
  sectionBody(/^### Arguments, output and refusals of embersynth connect$/) ?? "",
);
const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/embersynth.ts"));
const connectBody = enclosingBody(cli, "async function runConnect(");
const parseConnectBody = enclosingBody(cli, "function parseConnectFlags(");
const dispatch = enclosingBody(cli, "export async function runEmbersynth(");
const kubeconfig = readOrEmpty(join(REPO, "packages/core/src/config/kubeconfig.ts"));
const upsertNodeBody = enclosingBody(kubeconfig, "export function upsertNode(");
const mutateConfigBody = enclosingBody(kubeconfig, "export function mutateConfig(");
const saveConfigBody = enclosingBody(kubeconfig, "export function saveConfig(");
const loadConfigBody = enclosingBody(kubeconfig, "export function loadConfig(");
const defaultConfigPathBody = enclosingBody(kubeconfig, "export function defaultConfigPath(");
const schemaSrc = readOrEmpty(join(REPO, "packages/core/src/config/schema.ts"));
const dispatcherSrc = readOrEmpty(join(REPO, "packages/cli/src/dispatcher.ts"));
const binSrc = readOrEmpty(join(REPO, "packages/cli/src/bin.ts"));
const providerNodes = readOrEmpty(join(REPO, "packages/remote/src/config/provider-nodes.ts"));
const synthNodesBody = enclosingBody(providerNodes, "function synthesizeEmbersynthNodes(");
const remoteConfig = readOrEmpty(join(REPO, "packages/remote/src/config/embersynth.ts"));
const listSynthBody = enclosingBody(remoteConfig, "export function listSyntheticModelIds(");
const defaultEmbersynthPathBody = enclosingBody(
  remoteConfig,
  "export function defaultEmbersynthConfigPath(",
);

const CITED = [
  "packages/cli/src/commands/embersynth.ts",
  "packages/cli/src/dispatcher.ts",
  "packages/cli/src/bin.ts",
  "packages/core/src/config/kubeconfig.ts",
  "packages/core/src/config/schema.ts",
  "packages/remote/src/config/provider-nodes.ts",
  "packages/remote/src/config/embersynth.ts",
  "packages/cli/test/embersynth-cli.test.ts",
];

describe("#522 embersynth connect arguments output and refusals", () => {
  test("C1: section placement is after init sync show arguments and before demotion", () => {
    const headingAt = doc.indexOf("### Arguments, output and refusals of embersynth connect");
    const initSyncShowAt = doc.indexOf(
      "### Arguments, output and refusals of embersynth init, sync and show",
    );
    const demotionAt = doc.indexOf("### Demotion");

    expect(initSyncShowAt, "init sync show arguments heading").toBeGreaterThan(-1);
    expect(demotionAt, "demotion heading").toBeGreaterThan(-1);
    expect(headingAt, "section heading").toBeGreaterThan(-1);
    expect(headingAt, "section after init sync show arguments").toBeGreaterThan(initSyncShowAt);
    expect(headingAt, "section before demotion").toBeLessThan(demotionAt);
  });

  test("C2: URL argument parsing, refusal and dispatch are implemented and documented", () => {
    for (const needle of [
      "const url = argv[0];",
      'if (!url || url.startsWith("--"))',
      "embersynth connect: base URL is required\\n\\n${USAGE}",
      'if (sub === "connect") return await runConnect(argv.slice(1));',
    ]) {
      const body = needle.includes("sub ===") ? dispatch : connectBody;
      expect(body, needle).toContain(needle);
    }

    for (const sentence of [
      "`llamactl embersynth connect <url> [--name <n>] [--api-key-ref <ref>]`",
      "a missing first argument, or one starting with `--`, prints `embersynth connect: base URL is required`, a blank line and the usage on stderr and exits 1, so `llamactl embersynth connect --help` exits 1",
      "only the `--` prefix is checked, so `-h` in the URL position is taken as the URL",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("C3: connect flag scanning is implemented and documented", () => {
    for (const needle of [
      'let name = "embersynth";',
      "for (let i = 1; i < argv.length; i++)",
      "if (!name)",
      "--name requires a value",
      "apiKeyRef = argv[++i];",
      'arg === "--help" || arg === "-h"',
      "unknown flag: ${String(arg)}\\n\\n${USAGE}",
    ]) {
      expect(parseConnectBody, needle).toContain(needle);
    }
    expect(parseConnectBody, "no --name=<n> form").not.toContain('"--name="');
    expect(parseConnectBody, "no --path flag").not.toContain("--path");

    for (const sentence of [
      "`--name` defaults to `embersynth`",
      "`--name` with no value or an empty value refuses with `--name requires a value` and exits 1",
      "`--name` takes the next token even when it starts with `--`",
      "`--api-key-ref` with no value, or with an empty one, is silently dropped, so no `apiKeyRef` is written",
      "`-h` or `--help` after the URL prints the usage on stdout and exits 0 before anything is written",
      "every other token, including a second positional, `--json`, `--path` and `--name=<n>`, prints `unknown flag: <arg>` (lowercase), a blank line and the usage on stderr and exits 1",
      "the scan goes left to right and the first refusal or help wins",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("C4: global flags and the write target are implemented and documented", () => {
    for (const needle of [
      '"-n": "nodeName"',
      '"--context": "contextName"',
      '"--cluster-config": "configPath"',
    ]) {
      expect(dispatcherSrc, needle).toContain(needle);
    }
    expect(connectBody).toContain("const cfgPath = defaultConfigPath();");
    expect(connectBody).toContain("currentContext(cfg)");
    expect(defaultConfigPathBody).toContain('env["LLAMACTL_CONFIG"]');
    expect(defaultConfigPathBody).toContain('join(base, "config")');

    for (const sentence of [
      "`-n` is the global node flag that `extractGlobalFlags` (`packages/cli/src/dispatcher.ts`) removes, so `-n <name>` does not set the gateway name; use `--name`",
      "`--node`, `--context` and `--cluster-config` are removed and ignored",
      "the write always goes to `defaultConfigPath()` (`LLAMACTL_CONFIG`, else `config` under the llamactl home) and the kubeconfig's own `currentContext`",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("C5: URL normalisation, replacement write and validation are implemented and documented", () => {
    for (const needle of [
      'url.endsWith("/") ? url.slice(0, -1) : url',
      'normalized.endsWith("/v1") ? normalized : `${normalized}/v1`',
      "mutateConfigLocked(cfgPath",
      "upsertNode(cfg, ctx.cluster, {",
      'kind: "gateway"',
      'provider: "embersynth"',
      'endpoint: ""',
      "...(apiKeyRef ? { apiKeyRef } : {})",
    ]) {
      expect(connectBody, needle).toContain(needle);
    }
    expect(upsertNodeBody).toContain("c.nodes.filter((n) => n.name !== node.name)");
    expect(upsertNodeBody).toContain("nodes.push(node)");
    expect(mutateConfigBody).toContain("acquireConfigLock(path)");
    const parseAt = saveConfigBody.indexOf("ConfigSchema.parse(config);");
    const writeAt = saveConfigBody.indexOf("atomicWriteFile(path, yaml)");
    expect(parseAt, "saveConfig parses before writing").toBeGreaterThanOrEqual(0);
    expect(writeAt, "saveConfig writes after parsing").toBeGreaterThan(parseAt);
    expect(loadConfigBody).toContain("freshConfig()");
    expect(schemaSrc).toContain("baseUrl: z.url(),");
    expect(binSrc).toContain("const code = await main(parsedArgv);");

    for (const sentence of [
      "one trailing `/` is stripped and `/v1` is appended unless the URL already ends with `/v1`",
      "nothing probes the URL or checks that the embersynth YAML exists",
      "the node is written to the current context's cluster as `kind: gateway` with `endpoint` empty and `cloud: { provider: embersynth, baseUrl, apiKeyRef? }`",
      "a node of the same name in that cluster is replaced whatever its kind (removed and re-appended), so `--name local` replaces the local agent node",
      "with no kubeconfig file it starts from `freshConfig` and creates the file",
      "the save validates the whole config first, so a `baseUrl` that fails the schema's URL check (as `-h` does) throws before anything is written, and the uncaught error exits the CLI non-zero",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("C6: success output and read-time virtual nodes are implemented and documented", () => {
    for (const needle of [
      "registered embersynth gateway as node '${name}' → ${baseUrl}\\n",
      "will appear as ${name}.fusion-<profile>.",
      "embersynthMod.defaultEmbersynthConfigPath()",
    ]) {
      expect(connectBody, needle).toContain(needle);
    }
    expect(synthNodesBody).toContain('g.cloud?.provider === "embersynth"');
    expect(synthNodesBody).toContain("name: `${gw.name}.${m}`");
    expect(listSynthBody).toContain("Object.keys(cfg.syntheticModels)");
    expect(defaultEmbersynthPathBody.length).toBeGreaterThan(0);

    expect(section).toContain(
      "```text registered embersynth gateway as node '<name>' → <baseUrl> synthetic models from `<path>` will appear as <name>.fusion-<profile>.",
    );
    for (const sentence of [
      "exit 0, with the write done before either line prints",
      "`<path>` is `defaultEmbersynthConfigPath` (`packages/remote/src/config/embersynth.ts`), not a `--path` value",
      "the virtual nodes are made at read time by `synthesizeEmbersynthNodes` (`packages/remote/src/config/provider-nodes.ts`), one `<name>.<id>` node per key of that YAML's `syntheticModels`, so with no YAML or an empty map the gateway gets none",
    ]) {
      expect(section, sentence.slice(0, 100)).toContain(sentence);
    }
  });

  test("C7: cited paths exist and are named in the section", () => {
    for (const path of CITED) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
      expect(section, path).toContain(`\`${path}\``);
    }
  });
});
