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
const OBS = readOrEmpty(join(REPO, "packages/remote/src/workload/inference-observations.ts"));

function section(heading: string): string {
  const start = DOC.indexOf(heading);
  if (start === -1) return "";
  const fromHeading = DOC.slice(start);
  const nextHeading = fromHeading.indexOf("\n## ", 1);
  return flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
}

describe("#557 libosmos binary and capacity doc", () => {
  test("B1: binary and endpoint documents the osmos-api regular-file check", () => {
    expect(section("## Binary and endpoint")).toContain(
      "`osmos-api` itself must be an executable regular file, with any symlink followed: a directory or a non-executable file is refused at `validateSpec`, before the manifest is saved or a prior host is reaped. It is checked before its `osmos-serve` sibling.",
    );
    expect(SRC).toContain("libosmos requires osmos-api to be an executable regular file");
    const apiCheck = SRC.indexOf("const apiErr = osmosApiError(binary);");
    expect(apiCheck).toBeGreaterThan(-1);
    expect(apiCheck).toBeLessThan(SRC.indexOf("return osmosServeError(binary);"));
  });

  test("B2: model and identity documents the model-file launch preflight", () => {
    expect(section("## Model and identity")).toContain(
      "A missing model file, or a `rel` that names anything other than a regular file (symlinks followed), is refused by the launch preflight before the manifest is saved or a prior host is reaped, and again at launch before `osmos.json` is written.",
    );
    expect(SRC).toContain("libosmos requires an existing model file");
  });

  test("B3: capacity documents the strict osmos.json rules", () => {
    expect(section("## Capacity")).toContain(
      "The reader also refuses a config osmos-api would not boot from, so it never describes a server that cannot be running: an unknown or mistyped key, a missing `pack`, `model` or `max_context`, a `pack` over 63 bytes, a `model`, `picks`, `drafter` or `overlay` path that is empty or 4096 bytes or longer, a non-positive `budget_gib` or `drafted_budget_gib`, or a config file of 1 MiB or more yields no observation, and the HTTP slots fallback applies.",
    );
    for (const pin of [
      "z.strictObject(",
      "const MAX_OSMOS_CONFIG_BYTES = 1 << 20;",
      'Buffer.byteLength(value, "utf8") < 4096',
      'Buffer.byteLength(value, "utf8") <= 63',
    ]) {
      expect(OBS).toContain(pin);
    }
  });

  test("B4: capacity documents the symlinked workload dir and .osmos refusal", () => {
    expect(section("## Capacity")).toContain(
      "A symlinked workload directory or `.osmos` yields no observation either.",
    );
    expect(OBS).toContain("if (dir !== join(root, basename(directory))) return null;");
    expect(OBS).toContain("if ((await realpath(home)) !== home) return null;");
  });
});
