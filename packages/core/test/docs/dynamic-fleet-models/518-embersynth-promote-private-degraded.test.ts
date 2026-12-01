// Part of #518
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/embersynth.ts"));
const qualificationSection = flat(sectionBody(/^## Qualification and promotion/) ?? "");
const degradedPhrase =
  "qualification=degraded: still served, but embersynth ranks a node whose model is a degraded rel behind nodes serving a healthy one";

function usageText(): string {
  const marker = "const USAGE = `";
  const start = cli.indexOf(marker);
  expect(start, "USAGE template present").toBeGreaterThanOrEqual(0);
  const bodyStart = start + marker.length;
  const end = cli.indexOf("`;", bodyStart);
  expect(end, "USAGE template closing marker present").toBeGreaterThan(bodyStart);
  return cli.slice(bodyStart, end);
}

describe("#518 embersynth promote-private degraded output", () => {
  test("D1: implementation and docs pin the degraded promotion notice", () => {
    expect(cli).toContain(degradedPhrase);
    for (const needle of [
      degradedPhrase,
      "`DEGRADED_NODE_PRIORITY`",
      "`llamactl embersynth promote-private",
      "Part of #518",
      "never changes routing",
    ]) {
      expect(qualificationSection, needle).toContain(needle);
    }
  });

  test("D2: usage documents that degraded rels are not refused", () => {
    expect(usageText()).toContain("A degraded rel is not refused");
  });
});
