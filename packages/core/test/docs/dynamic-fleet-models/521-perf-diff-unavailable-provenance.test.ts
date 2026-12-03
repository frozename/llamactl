import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf diff unavailable provenance", () => {
  const sec = flat(sectionBody(/^### Provenance in a perf diff/) ?? "");
  const diffSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/diff.ts"));

  test("renderPerfDiffMd delegates the section to unavailableProvenanceLines", () => {
    expect(doc).toContain("### Provenance in a perf diff");
    expect(diffSrc).toContain('"Unavailable provenance:"');
    expect(enclosingBody(diffSrc, "export function renderPerfDiffMd(")).toContain(
      "unavailableProvenanceLines",
    );
  });

  test("the provenance documentation names the section, ordering and omission rule", () => {
    for (const needle of [
      "`Unavailable provenance:`",
      "`Unavailable metrics:`",
      "one line per field in table order, giving the field name and its reason",
      "omitted when no field is `unavailable`",
    ]) {
      expect(sec, needle).toContain(needle);
    }

    const tableMention = sec.indexOf("| Provenance | Baseline | Candidate | Verdict |");
    const unavailableMention = sec.indexOf("`Unavailable provenance:`");
    expect(tableMention).toBeGreaterThanOrEqual(0);
    expect(unavailableMention).toBeGreaterThan(tableMention);
  });
});
