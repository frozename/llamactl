// Part of #522: what llamactl apply -f prints and refuses for a z13 template
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../../src/catalog.js";
import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Reading `llamactl apply -f` output for a z13 template$/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

const cliSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/workload.ts"));
const applySrc = readOrEmpty(join(REPO, "packages/remote/src/workload/apply.ts"));
const template = readOrEmpty(join(REPO, "templates/workloads/gufo-glm53-exp-z13.yaml"));

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

describe("#522 llamactl apply -f output and refusals for a z13 template", () => {
  test("T1: placement is between the MCP dry-run qualification and the exclusive-window runbook", () => {
    section();

    const headingAt = doc.indexOf("### Reading `llamactl apply -f` output for a z13 template");
    const previousAt = doc.indexOf(
      "### Qualification flag in the MCP workload.apply dry-run preview",
    );
    const nextAt = doc.indexOf("## Exclusive-window runbook");
    expect(previousAt, "MCP workload.apply dry-run preview heading").toBeGreaterThanOrEqual(0);
    expect(nextAt, "exclusive-window runbook heading").toBeGreaterThanOrEqual(0);
    expect(headingAt, "after the MCP dry-run qualification section").toBeGreaterThan(previousAt);
    expect(headingAt, "before the exclusive-window runbook").toBeLessThan(nextAt);
  });

  test("T2: cited paths exist and every backticked repo path is pinned", () => {
    const s = section();

    for (const path of [
      "packages/cli/src/commands/workload.ts",
      "packages/remote/src/workload/apply.ts",
      "packages/core/src/workloadRuntime.ts",
      "templates/workloads/gufo-glm53-exp-z13.yaml",
    ]) {
      expect(s, path).toContain(path);
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }

    let citedCount = 0;
    for (const match of s.matchAll(/`((?:packages|templates|docs)\/[^`]+)`/g)) {
      const cited = match[1];
      expect(cited, "backticked repo path capture").toBeDefined();
      if (cited === undefined) continue;
      citedCount += 1;
      expect(existsSync(join(REPO, cited)), `cited path exists: ${cited}`).toBe(true);
    }
    expect(citedCount, "at least the four required cited paths").toBeGreaterThanOrEqual(4);
  });

  test("T3: disabled intent is preserved before applyManifest and disable stops through modelHostStop", () => {
    const s = section();

    expectNeedles(s, [
      "`preserveDisabledModelHostIntent`",
      "`disableModelHost`",
      "`modelHostStop`",
      "`applyManifest`",
    ]);

    const body = enclosingBody(cliSrc, "async function applyModelHostFromRaw(");
    expect(body, "applyModelHostFromRaw body").not.toBe("");
    const preserveAt = body.indexOf("preserveDisabledModelHostIntent(parsedHost)");
    const applyAt = body.indexOf("workloadApply.applyManifest(");
    expect(preserveAt, "disabled intent preservation call").toBeGreaterThanOrEqual(0);
    expect(applyAt, "applyManifest call").toBeGreaterThanOrEqual(0);
    expect(preserveAt, "disabled intent is preserved before applyManifest").toBeLessThan(applyAt);

    expect(cliSrc).toContain("if (!manifest.spec.enabled) saveModelHost(manifest);");
    expect(applySrc).toContain("return await disableModelHost(manifest, client, resolved);");
    const disableBody = enclosingBody(applySrc, "async function disableModelHost(");
    expect(disableBody, "disableModelHost body").not.toBe("");
    expect(disableBody).toContain(
      "client.modelHostStop.mutate({ workload: manifest.metadata.name })",
    );
    expect(disableBody).toContain("pid: null,");
  });

  test("T4: the success line and JSON shape match the z13 template endpoint", () => {
    const s = section();

    expectNeedles(s, [
      "`modelhost/<name>: ModelHost ready at http://<host>:<port> pid=remote`",
      "`action`",
      "`started`",
      "`pid`",
    ]);

    const body = enclosingBody(cliSrc, "function writeModelHostStarted(");
    expect(body, "writeModelHostStarted body").not.toBe("");
    expectNeedles(body, [
      ": ModelHost ready at ${outcome.endpoint}",
      '" pid=remote"',
      'action: "started",',
      'kind: "ModelHost",',
      "...flag,",
    ]);

    const name = /^metadata:\n\s+name:\s*(\S+)/m.exec(template)?.[1] ?? "";
    const host = /^\s+host:\s*(\S+)\s*$/m.exec(template)?.[1] ?? "";
    const port = /^\s+port:\s*(\d+)\s*$/m.exec(template)?.[1] ?? "";
    expect(name).toBe("gufo-glm53-exp");
    expect(host).toBe("127.0.0.1");
    expect(Number(port)).toBe(8081);
    expect(s).toContain(`modelhost/${name}: ModelHost ready at http://${host}:${port} pid=remote`);
  });

  test("T5: qualification output and the catalog stage for the template rel are pinned", () => {
    const s = section();

    const experimentalLine = "`  qualification: experimental (served only on an exact model pin)`";
    const degradedLine = "`  qualification: degraded (served but ranked behind healthy routes)`";
    expect(s, experimentalLine).toContain(flat(experimentalLine));
    expect(s, degradedLine).toContain(flat(degradedLine));

    expectNeedles(cliSrc, [
      "served only on an exact model pin",
      "served but ranked behind healthy routes",
      "  qualification: ${stage} (${qualificationDetail(stage)})",
    ]);
    expectNeedles(s, [
      "`qualificationStage`",
      "`catalogQualificationStages`",
      "`glm53-flash-aj-iq2xxs`",
    ]);

    const rel = /^\s+- rel:\s*(\S+)\s*$/m.exec(template)?.[1] ?? "";
    expect(rel).toBe(
      "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf",
    );
    const row = BUILTIN_CATALOG.find((entry) => entry.rel === rel);
    expect(row, `catalog row for ${rel}`).toBeDefined();
    expect(row?.id).toBe("glm53-flash-aj-iq2xxs");
    const stage = row?.qualification?.stage ?? "";
    expect(stage).toBe("experimental");
    expect(s).toContain(
      `The \`gufo-glm53-exp\` rel is the \`${row?.id ?? ""}\` catalog row, whose stage is \`${stage}\`, so this apply prints the ${stage} line`,
    );
  });

  test("T6: file, schema, flag, and disabled-stop refusals match their implementation strings", () => {
    const s = section();

    expectNeedles(s, [
      "`apply: file not found: <absolute path>`",
      "`apply: manifest YAML is not parseable`",
      "`apply: --force is not supported for ModelHost manifests`",
      "`apply: ModelHost manifest rejected: <schema error>`",
      "`apply: modelHostStop refused: <error>`",
      "`apply: modelHostStop failed: <message>`",
    ]);
    expectNeedles(cliSrc, [
      "apply: file not found: ${manifestPath}",
      "const manifestPath = resolvePath(parsed.file);",
      "apply: manifest YAML is not parseable",
      "apply: --force is not supported for ModelHost manifests",
      "apply: ModelHost manifest rejected: ",
    ]);
    expectNeedles(applySrc, [
      "modelHostStop refused: ${refused}",
      "modelHostStop failed: ${message}",
    ]);

    const body = enclosingBody(cliSrc, "async function applyLegacyFromRaw(");
    expect(body, "applyLegacyFromRaw body").not.toBe("");
    const refusalAt = body.indexOf("modelHostApplyFlagsRefusal(parsed)");
    const applyAt = body.indexOf("applyModelHostFromRaw(raw");
    expect(refusalAt, "ModelHost flag refusal check").toBeGreaterThanOrEqual(0);
    expect(applyAt, "ModelHost apply call").toBeGreaterThanOrEqual(0);
    expect(refusalAt, "--force is refused before a ModelHost apply starts").toBeLessThan(applyAt);
  });

  test("T9: a node client that fails to resolve prints apply: <message> after the disabled save", () => {
    const s = section();

    expectNeedles(s, ["`apply: <message>`", "`spec.node`", "`applyModelHostFromRaw`"]);
    expect(s).toContain("The disabled manifest is already stored by then too.");

    const body = enclosingBody(cliSrc, "async function applyModelHostFromRaw(");
    expect(body, "applyModelHostFromRaw body").not.toBe("");
    const preserveAt = body.indexOf("preserveDisabledModelHostIntent(parsedHost)");
    const tryAt = body.indexOf("try {");
    const clientAt = body.indexOf("getClient: (name) => getWorkloadNodeClient(name),");
    const catchAt = body.indexOf(
      "} catch (err) {\n    process.stderr.write(`apply: ${(err as Error).message}\\n`);\n    return 1;",
    );
    expect(preserveAt, "disabled intent preservation call").toBeGreaterThanOrEqual(0);
    expect(preserveAt, "stored before the try").toBeLessThan(tryAt);
    expect(tryAt, "client resolution is inside the try").toBeLessThan(clientAt);
    expect(catchAt, "catch-all prints apply: <message> and exits 1").toBeGreaterThan(clientAt);

    const hostBody = enclosingBody(applySrc, "async function applyModelHostManifest(");
    expect(hostBody, "applyModelHostManifest body").not.toBe("");
    const resolveAt = hostBody.indexOf("const client = opts.getClient(manifest.spec.node);");
    const disableAt = hostBody.indexOf(
      "return await disableModelHost(manifest, client, resolved);",
    );
    expect(resolveAt, "client resolution").toBeGreaterThanOrEqual(0);
    expect(resolveAt, "client resolves before the disable branch").toBeLessThan(disableAt);
    expect(
      hostBody.slice(0, resolveAt),
      "client resolution is not caught in apply.ts",
    ).not.toContain("try {");
  });

  test("T7: flag errors print the whole usage while help prints it on stdout and exits 0", () => {
    const s = section();

    expectNeedles(s, [
      "`-h`",
      "`--help`",
      "`--file=<path>`",
      "flag error prints the whole usage",
      "instead of the specific error",
      "prints the usage on stdout and exits 0",
    ]);

    const body = enclosingBody(cliSrc, "export async function runApply(");
    expect(body, "runApply body").not.toBe("");
    expect(body).toContain(
      'const stream = parsed.error === "help" ? process.stdout : process.stderr;',
    );
    expect(body).toContain("stream.write(APPLY_USAGE);");
    expect(cliSrc).toContain('arg.startsWith("--file=")');
  });

  test("T8: managed apply is out of scope, but the non-managed managed-runtime refusal is listed", () => {
    const s = section();

    expect(s).toContain("`--managed`");
    expect(s).toContain("out of scope");
    expect(s).not.toContain("ManagedStopIntentRequired");
    expectNeedles(s, [
      "`apply: use --managed with the owner agent for this runtime`",
      "`LOCAL_AI_RUNTIME_DIR`",
      "managed-runtime marker",
      "before the `--force` check and before anything is stored",
    ]);

    const body = enclosingBody(cliSrc, "async function applyLegacyFromRaw(");
    expect(body, "applyLegacyFromRaw body").not.toBe("");
    const markerAt = body.indexOf(
      "if (hasManagedRuntimeMarker(resolveEnv().LOCAL_AI_RUNTIME_DIR)) {",
    );
    const refusalAt = body.indexOf(
      'process.stderr.write("apply: use --managed with the owner agent for this runtime\\n");\n    return 1;',
    );
    const forceAt = body.indexOf("modelHostApplyFlagsRefusal(parsed)");
    const applyAt = body.indexOf("applyModelHostFromRaw(raw");
    expect(markerAt, "managed-runtime marker check").toBeGreaterThanOrEqual(0);
    expect(refusalAt, "managed-runtime refusal string and exit 1").toBeGreaterThan(markerAt);
    expect(refusalAt, "refused before the --force check").toBeLessThan(forceAt);
    expect(refusalAt, "refused before the ModelHost apply stores anything").toBeLessThan(applyAt);
  });
});
