// Part of #518
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const CLI_SRC = "packages/cli/src/commands/bench-schedule.ts";

describe("#518 bench schedule add qualification output", () => {
  test("D1: the qualification-flags section covers add output and refused adds", () => {
    const s = flat(sectionBody(/^### Qualification flags in bench schedule list and status/) ?? "");

    for (const needle of [
      "`bench schedule add`",
      "` qualification=experimental`",
      "` qualification=degraded`",
      "`added <id>`",
      "a refused add",
    ]) {
      expect(s, needle).toContain(needle);
    }
  });

  test("D2: the add output section links back to the qualification flags section", () => {
    const s = flat(sectionBody(/^### Output and plan refusals of bench schedule add/) ?? "");

    expect(s).toContain(
      "[Qualification flags in bench schedule list and status](#qualification-flags-in-bench-schedule-list-and-status)",
    );
  });

  test("D3: runAdd appends the risky qualification stage after a successful add", () => {
    const body = enclosingBody(readOrEmpty(join(REPO, CLI_SRC)), "async function runAdd(");

    expect(body).toContain("added ${planned.input.id}\\n");
    expect(body).toContain("  qualification=");
    expect(body).toMatch(/catalogQualificationStages|riskyStage/);
  });
});
