import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#521 perf stream errors", () => {
  const clientSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/client.ts"));

  test("S1 source pin: readEventStream recognises streamed errors", () => {
    const body = enclosingBody(clientSrc, "async function readEventStream(");

    expect(body).toContain("stream error: ");
  });

  test("S2 source pin: handleSseLine recognises llama.cpp error lines", () => {
    const body = enclosingBody(clientSrc, "function handleSseLine(");

    expect(body).toContain('line.startsWith("error:")');
  });

  test("D1 doc pin: capturing evidence documents stream-error propagation", () => {
    expect(doc).toContain("### Capturing evidence for an arm");
    const evidence = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

    for (const needle of [
      "stops reading the stream and throws `<path> stream error: <message>`",
      "`<metric> failed: <path> stream error: <message>`",
      "one failed stream in a c2 or c4 burst makes that level `unavailable`",
    ]) {
      expect(evidence, needle).toContain(needle);
    }
  });
});
