// Part of #518: Ops Chat catalog.list and workload.list flag experimental and degraded rels
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const HEADING = "### Qualification flags in the Ops Chat catalog.list and workload.list tools";
const RAW = sectionBody(
  /^### Qualification flags in the Ops Chat catalog\.list and workload\.list tools$/,
);
const S = flat(RAW ?? "");
const PROMOTIONS = flat(
  sectionBody(/^### Qualification flags in the MCP promotions and bench history tools/) ?? "",
);
const DISPATCH = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));

function sliceAfter(src: string, startToken: string, endToken: string): string {
  const i = src.indexOf(startToken);
  if (i < 0) return "";
  const j = src.indexOf(endToken, i + startToken.length);
  return src.slice(i, j < 0 ? src.length : j);
}

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

describe("#518 Ops Chat catalog.list and workload.list qualification flags", () => {
  test("the section sits after MCP catalog.list and before the exclusive window", () => {
    expect(RAW, "missing section").toBeDefined();

    const at = doc.indexOf(HEADING);
    expect(at).toBeGreaterThan(doc.indexOf("### Qualification flag in the MCP catalog.list tool"));
    expect(at).toBeLessThan(doc.indexOf("## Exclusive-window runbook"));
  });

  test("the section names the tools, procedures, dispatch, and flagged stages", () => {
    expect(RAW, "missing section").toBeDefined();
    expectDocNeedles([
      "`llamactl.catalog.list`",
      "`llamactl.workload.list`",
      "`catalogList`",
      "`workloadList`",
      "`packages/remote/src/ops-chat/dispatch.ts`",
      "`packages/remote/src/router.ts`",
      "`catalogQualificationStages`",
      "`installed`",
      "`experimental`",
      "`degraded`",
    ]);
  });

  test("the section pins exact-rel matching, aliases, and the signal-only contract", () => {
    expect(RAW, "missing section").toBeDefined();
    expectDocNeedles([
      "never changes routing",
      "alias",
      "`packages/remote/test/ops-chat-catalog-workload-qualification.test.ts`",
    ]);
  });

  test("both Ops Chat dispatch cases compute the shared stage map and flag rows by rel", () => {
    const catalogCase = sliceAfter(DISPATCH, 'case "llamactl.catalog.list":', 'case "');
    const workloadCase = sliceAfter(DISPATCH, 'case "llamactl.workload.list":', 'case "');

    for (const body of [catalogCase, workloadCase]) {
      expect(body).toContain("catalogQualificationStages");
      expect(body).toContain("stageFlag(stages, row.rel)");
    }
  });

  test("the promotions section names the two additional Ops Chat tools", () => {
    expect(PROMOTIONS).toContain("llamactl.catalog.list");
    expect(PROMOTIONS).toContain("llamactl.workload.list");
  });

  test("every backticked package or docs path cited by the section exists", () => {
    expect(RAW, "missing section").toBeDefined();

    const paths = new Set(
      [...S.matchAll(/`((?:packages|docs)\/[^`\s]+)`/g)]
        .map((match) => match[1])
        .filter((path): path is string => path !== undefined),
    );
    expect(paths.size).toBeGreaterThanOrEqual(3);
    for (const path of paths) {
      expect(readOrEmpty(join(REPO, path)).length, path).toBeGreaterThan(0);
    }
  });
});
