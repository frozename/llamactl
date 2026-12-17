import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf spec acceptance accepted-only counts", () => {
  const body = enclosingBody(
    readOrEmpty(join(REPO, "packages/eval/src/perf/normalise.ts")),
    "export function normaliseAcceptance(",
  );
  const evidence = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

  test("S1 source pin: accepted-only reasons stay inside normaliseAcceptance", () => {
    expect(body).toContain("accepted draft tokens but no drafted token count");
  });

  test("D1 doc pin: capturing evidence documents accepted-only draft counts", () => {
    expect(doc).toContain("### Capturing evidence for an arm");
    expect(evidence).toContain(
      "`engine reported <accepted> accepted draft tokens but no drafted token count`",
    );
    expect(evidence).toContain("`engine reports no draft acceptance`");
  });
});
