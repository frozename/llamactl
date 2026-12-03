// Part of #557
import { describe, expect, test } from "bun:test";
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
const PROXY = readOrEmpty(join(REPO, "packages/core/src/openaiProxy.ts"));

function capabilitiesSection(): string {
  const start = DOC.indexOf("## Capabilities");
  const fromHeading = start === -1 ? "" : DOC.slice(start);
  const nextHeading = fromHeading.indexOf("\n## ", 1);
  return flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
}

describe("#557 libosmos tool choice doc", () => {
  test("D1: capabilities section pins the proxy-side tool_choice refusal", () => {
    expect(capabilitiesSection()).toContain(
      "osmos-api accepts only an absent, null or `auto` `tool_choice`, so the proxy refuses any other `tool_choice` (`none`, `required` or a named function) with a 400 `unsupported-tool-choice` before forwarding, rather than letting osmos-api answer it with a 400.",
    );
  });

  test("D2: capabilities section no longer calls forced tool choice an upstream error", () => {
    expect(capabilitiesSection()).not.toContain("stays an upstream error");
  });

  test("D3: proxy source carries the unsupported-tool-choice refusal code", () => {
    expect(PROXY).toContain('"unsupported-tool-choice"');
  });
});
