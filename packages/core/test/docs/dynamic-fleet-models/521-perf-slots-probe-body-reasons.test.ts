import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

// Part of #521: perf slots probe body-reason slice.
describe("#521 perf slots probe body reasons", () => {
  const clientSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/client.ts"));
  const probeBody = enclosingBody(clientSrc, "export async function probeEngineSlots(");
  const sec = flat(sectionBody(/^### Concurrency slots for c2 and c4/) ?? "");

  test("source pin: probeEngineSlots names each /props body cause", () => {
    for (const needle of [
      "returned a non-JSON body: ",
      "carried no total_slots; engine slot count unknown",
      ", not a positive integer; engine slot count unknown",
    ]) {
      expect(probeBody, needle).toContain(needle);
    }
  });

  test("source pin: the stale generic body reason is gone", () => {
    expect(probeBody).not.toContain("carried no positive integer total_slots");
  });

  test("doc pin: the c2/c4 slot section states every body-cause template", () => {
    expect(doc).toContain("### Concurrency slots for c2 and c4");
    for (const needle of [
      "`returned a non-JSON body: <error>`",
      "`carried no total_slots`",
      "`carried total_slots <value>, not a positive integer`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });
});
