// Part of #518: Ops Chat composite.apply dry run flags experimental and degraded workload rels
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const HEADING = "### Qualification flag in the Ops Chat composite.apply dry-run preview";
const RAW = sectionBody(
  /^### Qualification flag in the Ops Chat composite\.apply dry-run preview$/,
);
const S = flat(RAW ?? "");
const DISPATCH = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));

function compositeApplyCase(src: string): string {
  const token = 'case "llamactl.composite.apply"';
  const start = src.indexOf(token);
  if (start < 0) return "";
  const end = src.indexOf('case "', start + token.length);
  return src.slice(start, end < 0 ? src.length : end);
}

describe("#518 Ops Chat composite.apply dry-run workload qualification flags", () => {
  test("D1: the section sits between the Ops Chat workload.apply preview and the z13 apply output", () => {
    const at = doc.indexOf(HEADING);
    const workloadAt = doc.indexOf(
      "### Qualification flag in the Ops Chat workload.apply dry-run preview",
    );
    const z13At = doc.indexOf("### Reading `llamactl apply -f` output for a z13 template");

    expect(at, "missing Ops Chat composite.apply dry-run heading").toBeGreaterThanOrEqual(0);
    expect(workloadAt, "missing Ops Chat workload.apply dry-run heading").toBeGreaterThanOrEqual(0);
    expect(z13At, "missing z13 apply output heading").toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(workloadAt);
    expect(at).toBeLessThan(z13At);
  });

  test("D2: the section pins the preview shape, stages, implementation, and signal-only contract", () => {
    expect(RAW, "missing section").toBeDefined();

    for (const needle of [
      "`llamactl.composite.apply`",
      "`packages/remote/src/ops-chat/dispatch.ts`",
      "`workloadQualificationStages`",
      "`{ name, rel, qualificationStage }`",
      "`catalogQualificationStages`",
      "`experimental`",
      "`degraded`",
      "manifest order",
      "alias",
      "`spec.node`",
      "packages/remote/test/ops-chat-composite-apply-dry-run-qualification.test.ts",
      "never changes routing or what the wet apply does",
    ]) {
      expect(S, needle).toContain(needle);
    }
  });

  test("D3: the composite.apply dispatch case computes workloadQualificationStages", () => {
    const body = compositeApplyCase(DISPATCH);

    expect(body).toContain("workloadQualificationStages");
  });
});
