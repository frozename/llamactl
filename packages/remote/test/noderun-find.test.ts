import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NodeRun } from "../src/workload/noderun-schema.js";

import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import * as storeMod from "../src/workload/noderun-store.js";

const findNodeRunExport = (storeMod as Record<string, unknown>)["findNodeRun"];
type FindNodeRun = (name: string, dir?: string) => NodeRun | null;

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-noderun-find-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeNodeRunFile(fileName: string, metadataName: string, specLines: string[]): void {
  writeFileSync(
    join(dir, fileName),
    `${[
      "apiVersion: llamactl/v1",
      "kind: NodeRun",
      "metadata:",
      `  name: ${metadataName}`,
      "spec:",
      "  node: z13",
      "  infra:",
      "    - pkg: llama-cpp",
      "      version: b4500",
      ...specLines.map((line) => `  ${line}`),
    ].join("\n")}\n`,
    "utf8",
  );
}

function findNodeRun(name: string, lookupDir: string): NodeRun | null {
  expect(typeof findNodeRunExport).toBe("function");
  return (findNodeRunExport as FindNodeRun)(name, lookupDir);
}

test("F0: noderun-store exports findNodeRun", () => {
  expect(typeof findNodeRunExport).toBe("function");
});

test("F1: findNodeRun returns a non-canonical file whose metadata.name matches", () => {
  writeNodeRunFile("gpu1-copy.yaml", "gpu1", ["residency:", "  minResidencySeconds: 300"]);

  const found = findNodeRun("gpu1", dir);

  expect(found).toMatchObject({
    metadata: { name: "gpu1" },
    spec: { residency: { minResidencySeconds: 300 } },
  });
});

test("F2: findNodeRun does not select a file stem whose metadata.name differs", () => {
  writeNodeRunFile("gpu1.yaml", "gpu2", ["residency:", "  switchCooldownSeconds: 60"]);

  expect(findNodeRun("gpu1", dir)).toBeNull();
});

test("F3: findNodeRun prefers the canonical file over a valid duplicate", () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", ["residency:", "  minResidencySeconds: 300"]);
  writeNodeRunFile("gpu1-copy.yaml", "gpu1", ["residency:", "  minResidencySeconds: 900"]);

  const found = findNodeRun("gpu1", dir);

  expect(found).toMatchObject({
    metadata: { name: "gpu1" },
    spec: { residency: { minResidencySeconds: 300 } },
  });
});

test("F4: findNodeRun falls back to a valid duplicate when the canonical file is invalid", () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", ["residency:", "  unknownKnob: 1"]);
  writeNodeRunFile("gpu1-b.yaml", "gpu1", ["residency:", "  minResidencySeconds: 120"]);

  const found = findNodeRun("gpu1", dir);

  expect(found).toMatchObject({
    metadata: { name: "gpu1" },
    spec: { residency: { minResidencySeconds: 120 } },
  });
});

test("F5: findNodeRun returns null for a missing name or nonexistent directory", () => {
  expect(findNodeRun("missing", dir)).toBeNull();
  expect(findNodeRun("missing", join(dir, "does-not-exist"))).toBeNull();
});
