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
const THINKING_SRC = readOrEmpty(join(REPO, "packages/core/src/engines/libosmos-thinking.ts"));
const PROXY = readOrEmpty(join(REPO, "packages/core/src/openaiProxy.ts"));

function greedyOnlySection(): string {
  const start = DOC.indexOf("## Greedy-only serving");
  const fromHeading = start === -1 ? "" : DOC.slice(start);
  const nextHeading = fromHeading.indexOf("\n## ", 1);
  return flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
}

test("T1: the greedy-only serving section documents anthropic thinking-disabled carry-through", () => {
  expect(greedyOnlySection()).toContain(
    'when a `/v1/messages` request on a libosmos route sets `thinking.type` to `disabled`, the proxy adds `"thinking": {"type": "disabled"}` to the translated chat body',
  );
});

test("T2: the greedy-only serving section documents that absent sampling keys stay absent", () => {
  expect(greedyOnlySection()).toContain("absent sampling keys are never added");
});

test("T3: the libosmos thinking module exports the anthropic carry helper", () => {
  expect(THINKING_SRC).toContain("export function carryLibosmosAnthropicThinkingDisabled(");
});

test("T4: the proxy applies the anthropic thinking carry helper to the parsed routed body", () => {
  expect(PROXY).toContain("carryLibosmosAnthropicThinkingDisabled(parsedBody,");
});

test("T5: the proxy still applies the token-cap clamp to the parsed routed body", () => {
  expect(PROXY).toContain("clampLibosmosTokenCaps(parsedBody)");
});
