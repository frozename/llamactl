// Part of #557
import { expect, test } from "bun:test";
import { join, resolve } from "node:path";

import { existsSync, readFileSync } from "../../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../../..");

function readOrEmpty(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function flat(s: string): string {
  return s.replaceAll(/\s+/g, " ");
}

const DOC = readOrEmpty(join(REPO, "docs/libosmos-worker.md"));
const TOKEN_CAP_SRC = readOrEmpty(join(REPO, "packages/core/src/engines/libosmos-token-cap.ts"));
const PROXY = readOrEmpty(join(REPO, "packages/core/src/openaiProxy.ts"));

function greedyOnlySection(): string {
  const start = DOC.indexOf("## Greedy-only serving");
  const fromHeading = start === -1 ? "" : DOC.slice(start);
  const nextHeading = fromHeading.indexOf("\n## ", 1);
  return flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
}

test("D1: the greedy-only serving section documents the token-cap clamp", () => {
  expect(greedyOnlySection()).toContain(
    "clamps an integer `max_completion_tokens` or `max_tokens` above 999,999,999 to 999,999,999",
  );
});

test("D2: the greedy-only serving section documents byte identity at or under the cap", () => {
  expect(greedyOnlySection()).toContain(
    "An already-greedy body whose token caps are at most 999,999,999 stays byte-identical",
  );
});

test("D3: the libosmos token-cap module exports the cap constant and clamp helper", () => {
  expect(TOKEN_CAP_SRC).toContain("export const LIBOSMOS_MAX_TOKEN_CAP = 999_999_999;");
  expect(TOKEN_CAP_SRC).toContain("export function clampLibosmosTokenCaps(");
});

test("D4: the proxy applies the token-cap clamp to the parsed routed body", () => {
  expect(PROXY).toContain("clampLibosmosTokenCaps(parsedBody)");
});
