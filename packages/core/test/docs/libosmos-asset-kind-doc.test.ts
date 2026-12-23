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

describe("#557 libosmos asset kind documentation", () => {
  test("D1: config documentation requires --picks to be a regular file", () => {
    expect(flat(configAndLaunchSection())).toContain("`--picks` must name a regular file");
  });

  test("D2: config documentation requires --dspark to be a directory", () => {
    expect(flat(configAndLaunchSection())).toContain("`--dspark` must name a directory");
  });

  test("D3: config documentation no longer allows a file drafter", () => {
    expect(configAndLaunchSection()).not.toContain(
      "A directory is allowed, because the shipped DSpark drafter assets are directories",
    );
  });

  test("D4: source carries the launch-time kind refusal messages", () => {
    expect(SRC).toContain("libosmos requires --picks to be a regular file");
    expect(SRC).toContain("libosmos requires --dspark to be a directory");
  });

  test("D5: config documentation requires preflight and launch asset checks", () => {
    expect(flat(configAndLaunchSection())).toContain(
      "Both are checked with symlinks followed before the manifest is saved or a prior host is reaped, and again at launch before `osmos.json` is replaced.",
    );
  });

  test("D6: source no longer exempts asset flags from preflight", () => {
    expect(SRC).not.toContain("Asset flags are not checked here");
    expect(SRC.replaceAll(/\n\s*\/\/\s*/g, " ")).not.toContain("Asset flags are not checked here");
  });
});
