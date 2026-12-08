/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/no-confusing-void-expression -- Bun's rejects/resolves matchers are typed as void. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadModels } from "../src/matrix/cli.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eval-load-models-duplicate-names-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function commonFields(): Record<string, unknown> {
  return {
    name: "m1",
    quant: "Q4_K_M",
    family: "qwen",
    size_params: "8b",
    host: "127.0.0.1",
    port: 8080,
    extra_args: ["--ctx-size", "4096"],
  };
}

function baseSpec(): Record<string, unknown> {
  return { ...commonFields(), gguf_path: "/models/m1.gguf" };
}

function writeSpec(entries: unknown): string {
  const path = join(dir, "models.json");
  writeFileSync(path, JSON.stringify(entries));
  return path;
}

describe("loadModels duplicate model names", () => {
  test("refuses duplicate names across engines", async () => {
    const path = writeSpec([baseSpec(), { ...baseSpec(), engine: "gufo", managed: false }]);

    await expect(loadModels(path)).rejects.toThrow(
      "refusing to run models spec " + path + ": duplicate model names m1;",
    );
  });

  test("reports each repeated name once in first-appearance order", async () => {
    const path = writeSpec([
      baseSpec(),
      { ...baseSpec(), name: "m2" },
      baseSpec(),
      { ...baseSpec(), name: "m2" },
      { ...baseSpec(), name: "m3" },
      { ...baseSpec(), name: "m2" },
    ]);

    await expect(loadModels(path)).rejects.toThrow("duplicate model names m1, m2;");
    await expect(loadModels(path)).rejects.toThrow(
      "matrix cells and provenance are keyed by run id and model name, so a later entry would overwrite an earlier one",
    );
  });

  test("quarantine refusal still precedes the duplicate-name check", async () => {
    const path = writeSpec([{ ...baseSpec(), quarantined: { reason: "bad binary" } }, baseSpec()]);

    await expect(loadModels(path)).rejects.toThrow("refusing to run quarantined models spec");
  });

  test("field validation still precedes the duplicate-name check", async () => {
    const path = writeSpec([baseSpec(), { ...baseSpec(), port: "8080" }]);

    await expect(loadModels(path)).rejects.toThrow("invalid ModelSpec: missing/bad field port");
  });

  test("names differing only by case or whitespace remain distinct", async () => {
    const entries = [baseSpec(), { ...baseSpec(), name: "M1" }, { ...baseSpec(), name: "m1 " }];
    const path = writeSpec(entries);

    const loaded: unknown = await loadModels(path);
    expect(loaded).toEqual(entries);
  });

  test("distinct names still load", async () => {
    const entries = [baseSpec(), { ...baseSpec(), name: "m2" }];
    const path = writeSpec(entries);

    const loaded: unknown = await loadModels(path);
    expect(loaded).toEqual(entries);
  });
});
