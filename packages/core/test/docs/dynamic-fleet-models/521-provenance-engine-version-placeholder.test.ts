// Part of #521

import { expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const R =
  "engine --version reported version 0, the placeholder llama.cpp prints for a build without git metadata";
const provenanceSrc = readOrEmpty(join(REPO, "packages/eval/src/perf/provenance.ts"));
const sec = flat(sectionBody(/^### Capturing evidence for an arm/) ?? "");

test("source records a bare engine version 0 as unavailable with the named reason", () => {
  expect(provenanceSrc).toContain(R);
  const body = enclosingBody(provenanceSrc, "async function readBinaryFields(");
  expect(body).toContain('=== "0"');
  expect(body).toContain("ENGINE_VERSION_PLACEHOLDER_REASON");
});

test("evidence capture documentation states the placeholder version rule without a citation", () => {
  expect(sec).toContain(
    'A `--version` line of `version: 0 (unknown)`, which llama.cpp prints for a build without git metadata, records `engine_version` null with the reason "engine --version reported version 0, the placeholder llama.cpp prints for a build without git metadata" instead of the placeholder `0`.',
  );
});
