// Part of #518
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### What `catalog add` derives and refuses/);
const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/catalog.ts"));

function section(): string {
  expect(S, "missing '### What `catalog add` derives and refuses' section").toBeDefined();
  return flat(S ?? "");
}

function bodyFrom(marker: string): string {
  const start = cli.indexOf(marker);
  expect(start, `${marker} present`).toBeGreaterThanOrEqual(0);
  const end = cli.indexOf("\n}\n", start);
  expect(end, `${marker} closing brace present`).toBeGreaterThan(start);
  return cli.slice(start, end);
}

describe("#518 catalog add qualification stage", () => {
  test("D1: documents the catalog add qualification readout contract", () => {
    const s = section();
    for (const needle of [
      "qualification=<stage>",
      "fourth line",
      "`catalogQualificationStages`",
      "experimental or degraded",
      "never changes routing, the written row or the exit code",
    ]) {
      expect(s, needle).toContain(needle);
    }
  });

  test("D2: pins the add implementation's stage-line helper", () => {
    expect(bodyFrom("async function writeCuratedEntry(")).toContain(
      "addedStageLine(result.entry.rel)",
    );
    expect(bodyFrom("function addedStageLine(")).toContain("catalogQualificationStages(");
  });
});
