// Part of #518: catalog list --json qualificationStage readout
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Reading candidate rows with `catalog list` and `catalog status`/);

const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/catalog.ts"));

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

function runListBody(): string {
  const start = cli.indexOf("async function runList(");
  expect(start, "runList present").toBeGreaterThanOrEqual(0);
  const end = cli.indexOf("\n}\n", start);
  expect(end, "runList closing brace present").toBeGreaterThan(start);
  return cli.slice(start, end);
}

describe("#518 catalog list qualificationStage", () => {
  test("documents that only local experimental/degraded rows are annotated", () => {
    const s = section();
    for (const needle of [
      "A local `--json` row carries `qualificationStage` only when its rel's routing stage is `experimental` or `degraded`",
      "`withListQualificationStage`",
      "a `--node <node>` row is never annotated, because the stage map is node-local",
    ]) {
      expect(s, needle).toContain(needle);
    }
  });

  test("ships the helper that flags only experimental and degraded stages", () => {
    expect(cli).toContain("function withListQualificationStage(");
    expect(cli).toContain('return stage === "experimental" || stage === "degraded"');
    expect(cli).toContain("? { ...entry, qualificationStage: stage }");
  });

  test("the remote branch passes no stages", () => {
    const body = flat(runListBody());
    expect(body).toContain(
      "const stages = isLocalDispatch() ? workloadRuntime.catalogQualificationStages(envMod.resolveEnv()) : undefined;",
    );
    expect(body).toContain("stages === undefined ? entries : entries.map(");
    expect(body.split("catalogQualificationStages(")).toHaveLength(2);
  });
});
