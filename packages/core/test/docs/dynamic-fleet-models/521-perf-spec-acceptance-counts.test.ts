import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf spec acceptance counts", () => {
  const body = enclosingBody(
    readOrEmpty(join(REPO, "packages/eval/src/perf/normalise.ts")),
    "export function normaliseAcceptance(",
  );
  const evidence = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

  test("S1 source pin: draft-count reasons stay inside normaliseAcceptance", () => {
    expect(body).toContain("drafted tokens but no accepted draft token count");
    expect(body).toContain("a drafted token count must be a non-negative integer");
    expect(body).toContain("an accepted draft token count must be a non-negative integer");
    expect(body).toContain("engine reports no draft acceptance");
  });

  test("D1 doc pin: capturing evidence documents partial and malformed draft counts", () => {
    expect(doc).toContain("### Capturing evidence for an arm");
    expect(evidence).toContain(
      "`engine reported <drafted> drafted tokens but no accepted draft token count`",
    );
    expect(evidence).toContain(
      "`engine reported <drafted> drafted tokens; a drafted token count must be a non-negative integer`",
    );
    expect(evidence).toContain(
      "`engine reported <accepted> accepted draft tokens of <drafted> drafted; an accepted draft token count must be a non-negative integer`",
    );
    expect(evidence).toContain("`engine reports no draft acceptance`");
    expect(evidence).toContain("zero drafted tokens or a ratio above 1 still records that reason");
  });
});
