// Part of #518
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#518 cli embersynth sync degraded-node output", () => {
  test("D1: qualification docs pin the CLI sync degraded-node contract", () => {
    const q = flat(sectionBody(/^## Qualification and promotion/) ?? "");
    for (const needle of [
      "`llamactl embersynth sync`",
      "`qualification=degraded: node <id> serves <modelId> at priority <priority>`",
      "packages/cli/test/embersynth-sync-degraded-nodes.test.ts",
      "never changes the YAML or the exit code",
    ]) {
      expect(q).toContain(needle);
    }
  });

  test("D2: init and sync share the live-env degraded-node line helper", () => {
    const src = readOrEmpty(join(REPO, "packages/cli/src/commands/embersynth.ts"));
    const helper = enclosingBody(src, "function degradedNodeLines(");
    expect(helper).toContain("embersynthQualificationStages(process.env)");
    expect(helper).toContain("qualification=degraded: node ${");
    expect(enclosingBody(src, "async function runSync(")).toContain("degradedNodeLines(");
    expect(enclosingBody(src, "async function runInit(")).toContain("degradedNodeLines(");
  });
});
