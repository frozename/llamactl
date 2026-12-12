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
const LIBOSMOS_SRC = readOrEmpty(join(REPO, "packages/core/src/engines/libosmos.ts"));

function configAndLaunchSection(): string {
  const start = DOC.indexOf("## Config and launch");
  const fromHeading = start === -1 ? "" : DOC.slice(start);
  const nextHeading = fromHeading.indexOf("\n## ", 1);
  return flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
}

test("D1: the config and launch section documents the slot-dir environment contract", () => {
  expect(configAndLaunchSection()).toContain("`OSMOS_SLOT_DIR`");
  expect(configAndLaunchSection()).toContain("`OSMOS_SLOT_KEEP`");
  expect(configAndLaunchSection()).toContain("`OSMOS_SLOT_GB`");
  expect(configAndLaunchSection()).toContain("`.osmos/slots`");
});

test("D2: the config and launch section documents spec.env precedence", () => {
  expect(configAndLaunchSection()).toContain("a `spec.env` `OSMOS_SLOT_DIR` still wins");
});

test("D3: the config and launch section documents runtime-dir disk accounting", () => {
  expect(configAndLaunchSection()).toContain("counts against the runtime dir's disk");
});

test("D4: the adapter source builds OSMOS_SLOT_DIR into envOverrides", () => {
  expect(LIBOSMOS_SRC).toContain("OSMOS_SLOT_DIR: join(");
  expect(LIBOSMOS_SRC).toContain("envOverrides");
});
