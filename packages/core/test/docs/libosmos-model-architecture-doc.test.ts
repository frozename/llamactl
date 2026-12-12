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

function section(heading: string): string {
  const lines = DOC.split("\n");
  const start = lines.indexOf(heading);
  if (start === -1) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return (end === -1 ? lines.slice(start) : lines.slice(start, start + 1 + end)).join("\n");
}

const MODEL_AND_IDENTITY = flat(section("## Model and identity"));

describe("#557 libosmos model architecture doc", () => {
  test("D1: documents the architecture refusal and unreadable-header behavior", () => {
    expect(MODEL_AND_IDENTITY).toContain(
      "The model file's GGUF header must declare a `general.architecture` that osmos-api has a chat dialect for, `deepseek41` or `qwen4exp`: a header that names any other architecture is refused before the manifest is saved or a prior host is reaped, and again at launch. A file whose header cannot be read is left to osmos-api.",
    );
  });

  test("D2: keeps the osmos-<pack> identity contract", () => {
    expect(MODEL_AND_IDENTITY).toContain("`osmos-<pack>`");
  });
});
