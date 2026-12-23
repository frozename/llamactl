import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf diff own metric direction", () => {
  const diffSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/diff.ts"));
  const sec = flat(sectionBody(/^### Comparing perf runs for an arm/) ?? "");

  test("diffPerfRuns looks up metric direction with Object.hasOwn", () => {
    expect(enclosingBody(diffSrc, "export function diffPerfRuns(")).toContain(
      "Object.hasOwn(PERF_METRIC_HIGHER_IS_BETTER, metricName)",
    );
  });

  test("the perf-diff documentation names prototype keys as unavailable metrics", () => {
    expect(doc).toContain("### Comparing perf runs for an arm");
    const ownKeySentence =
      sec
        .split(/(?<=[.!?])\s+/)
        .find(
          (sentence) =>
            sentence.includes("only its own keys") &&
            sentence.includes("`constructor`") &&
            sentence.includes("`toString`"),
        ) ?? "";

    expect(ownKeySentence).toContain("only its own keys");
    expect(ownKeySentence).toContain("`constructor`");
    expect(ownKeySentence).toContain("`toString`");
    expect(ownKeySentence).toContain("`unavailable`");
    expect(ownKeySentence).toContain("never `regressed`");
  });
});
