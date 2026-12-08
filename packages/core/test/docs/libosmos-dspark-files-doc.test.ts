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
const SRC = readOrEmpty(join(REPO, "packages/core/src/engines/libosmos.ts"));

function configAndLaunchSection(): string {
  const start = DOC.indexOf("## Config and launch");
  const fromHeading = start === -1 ? "" : DOC.slice(start);
  const nextHeading = fromHeading.indexOf("\n## ", 1);
  return nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading);
}

describe("#557 libosmos DSpark file documentation", () => {
  test("D1: config documentation names the required drafter files", () => {
    expect(flat(configAndLaunchSection())).toContain("`dspark.json` and `dspark.bin`");
  });

  test("D2: source carries the required-file check and refusal message", () => {
    expect(SRC).toContain('["dspark.json", "dspark.bin"]');
    expect(SRC).toContain("libosmos requires --dspark to contain a regular");
  });

  test("D3: config documentation keeps the preflight and launch check timing", () => {
    expect(flat(configAndLaunchSection())).toContain(
      "Both are checked with symlinks followed before the manifest is saved or a prior host is reaped, and again at launch before `osmos.json` is replaced.",
    );
  });
});
