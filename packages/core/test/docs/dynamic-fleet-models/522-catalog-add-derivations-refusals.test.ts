import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { addCurated } from "../../../src/catalogWriter.js";
import { quantFromRel } from "../../../src/quant.js";
import { RESIDENCY_GROUPS } from "../../../src/residency/lifecycle.js";
import { existsSync } from "../../../src/safe-fs.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import {
  doc,
  enclosingBody,
  exclusiveRows,
  flat,
  readOrEmpty,
  REPO,
  sectionBody,
} from "./helpers.js";

// Part of #522: what `llamactl catalog add` derives and refuses.
const S = sectionBody(/^### What `catalog add` derives and refuses/);

const catalogSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/catalog.ts"));
const writerSrc = readOrEmpty(join(REPO, "packages/core/src/catalogWriter.ts"));

function section(): string {
  expect(S, "missing '### What `catalog add` derives and refuses' section").toBeDefined();
  return flat(S ?? "");
}

const CITED_PATHS = [
  [
    "packages/cli/src/commands/catalog.ts",
    [
      "async function runAdd(",
      "async function writeCuratedEntry(",
      "export function parseAddArgs",
      "Added curated entry to ",
    ],
  ],
  [
    "packages/core/src/catalogWriter.ts",
    [
      "export async function addCurated",
      "function deriveEntryId",
      "function deriveFamily",
      "async function resolveClass",
      "invalid class '",
      "contains illegal control character",
      "is not declared (declared: ",
    ],
  ],
  ["packages/core/src/quant.ts", ["export function quantFromRel"]],
  ["packages/core/src/discovery.ts", ["export function classifyRepo"]],
  ["packages/core/src/residency/lifecycle.ts", ["RESIDENCY_GROUPS"]],
] as const;

describe("#522 catalog add derivations and refusals doc", () => {
  test("T0: the subsection sits between adding and reading candidate rows", () => {
    const s = section();
    expect(s.length).toBeGreaterThan(0);

    const heading = "### What `catalog add` derives and refuses";
    const at = doc.indexOf(heading);
    expect(at, "heading present").toBeGreaterThanOrEqual(0);
    expect(at, "after ### Adding custom candidate rows").toBeGreaterThan(
      doc.indexOf("### Adding custom candidate rows"),
    );
    expect(at, "before ### Reading candidate rows with").toBeLessThan(
      doc.indexOf("### Reading candidate rows with"),
    );
    expect(at, "before ## Residency states and exclusion").toBeLessThan(
      doc.indexOf("## Residency states and exclusion"),
    );
  });

  test("T1: every cited path exists and carries the cited symbols", () => {
    const s = section();
    for (const [path] of CITED_PATHS) {
      expect(s, `section cites ${path}`).toContain(path);
    }

    for (const [path, symbols] of CITED_PATHS) {
      const absolute = join(REPO, path);
      expect(existsSync(absolute), `cited path exists: ${path}`).toBe(true);
      const src = readOrEmpty(absolute);
      for (const symbol of symbols) {
        expect(src, `${path} contains ${symbol}`).toContain(symbol);
      }
    }
  });

  test("T2: derivation rules are documented and pinned to the writer", () => {
    const s = section();
    for (const needle of [
      "<repo-basename>/<file>",
      "verbatim",
      "deriveFamily",
      "gemma4",
      "qwen36",
      "qwen35",
      "glm53",
      "deepseek41",
      "mimo26",
      "deepseek",
      "custom",
      "candidate",
      "multimodal",
      "reasoning",
      "general",
      "gguf",
      "mlx",
    ]) {
      expect(s, needle).toContain(needle);
    }

    const deriveBody = enclosingBody(writerSrc, "function deriveEntryId(");
    expect(deriveBody).toContain("repoBase.toLowerCase()");
    expect(deriveBody).toContain("quantFromRel(rel)");
    expect(writerSrc).toContain('nonEmptyOr(input.scope, "candidate")');
    expect(writerSrc).toContain('/\\.gguf$/i.test(fileBasename) ? "gguf" : "mlx"');
    expect(writerSrc).toContain('fileOrRel.includes("/") ? fileOrRel : `');
  });

  test("T3: colliding custom-quant ids are documented and exclusive rows stay custom", () => {
    const s = section();
    for (const needle of [
      "<repo-basename>-custom",
      "findByRel",
      "the last row carrying that id",
      "deepseek-v4.1-flash-1017-gguf-custom",
    ]) {
      expect(s, needle).toContain(needle);
    }

    expect(exclusiveRows.length).toBe(9);
    for (const row of exclusiveRows) {
      expect(quantFromRel(row.rel), row.id).toBe("custom");
    }
  });

  describe("T4 behavioural addCurated in a temp runtime", () => {
    let temp: ReturnType<typeof makeTempRuntime>;
    let originalEnv: NodeJS.ProcessEnv;

    beforeEach(() => {
      temp = makeTempRuntime();
      originalEnv = { ...process.env };
      for (const [key, value] of Object.entries(envForTemp(temp))) {
        if (value !== undefined) process.env[key] = value;
      }
    });

    afterEach(() => {
      for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) Reflect.deleteProperty(process.env, key);
      }
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value !== undefined) process.env[key] = value;
      }
      temp.cleanup();
    });

    test("T4: custom GGUF and MLX adds derive ids, scopes, formats and refusals", async () => {
      const s = section();
      for (const needle of [
        "DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF/IQ2_M",
        "DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF/IQ1_M",
        "Catalog already contains <rel>",
        "mlx",
      ]) {
        expect(s, needle).toContain(needle);
      }

      const ggufRepo = "unsloth/DeepSeek-V4.1-Flash-1017-GGUF";
      const firstRel = "UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf";
      const first = await addCurated({
        repo: ggufRepo,
        fileOrRel: firstRel,
        class: "reasoning",
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.entry.id).toBe("deepseek-v4.1-flash-1017-gguf-custom");
      expect(first.entry.scope).toBe("candidate");
      expect(first.entry.rel).toBe(firstRel);

      const secondRel = "UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
      const second = await addCurated({
        repo: ggufRepo,
        fileOrRel: secondRel,
        class: "reasoning",
      });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.entry.id).toBe("deepseek-v4.1-flash-1017-gguf-custom");

      const rcoRepo = "ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF";
      const mlxRel = "DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF/IQ2_M";
      const mlx = await addCurated({
        repo: rcoRepo,
        fileOrRel: mlxRel,
        class: "reasoning",
      });
      expect(mlx.ok).toBe(true);
      if (!mlx.ok) return;
      expect(mlx.entry.format).toBe("mlx");
      expect(mlx.entry.rel).toBe(mlxRel);

      const builtinRel = "DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF/IQ1_M";
      const duplicate = await addCurated({
        repo: rcoRepo,
        fileOrRel: builtinRel,
        class: "reasoning",
      });
      expect(duplicate.ok).toBe(false);
      if (duplicate.ok) return;
      expect(duplicate.error).toBe(`Catalog already contains ${builtinRel}`);

      const invalidClass = await addCurated({
        repo: ggufRepo,
        fileOrRel: "vision-refusal.gguf",
        class: "vision",
      });
      expect(invalidClass.ok).toBe(false);
      if (invalidClass.ok) return;
      expect(invalidClass.error).toBe("invalid class 'vision'");

      const emptyRepo = await addCurated({
        repo: "",
        fileOrRel: "x.gguf",
        class: "reasoning",
      });
      expect(emptyRepo.ok).toBe(false);
      if (emptyRepo.ok) return;
      expect(emptyRepo.error.startsWith("Usage: llamactl catalog add")).toBe(true);
    });
  });

  test("T5: refusal messages and validation order are documented and pinned", () => {
    const s = section();
    for (const needle of [
      "invalid class '<class>'",
      "catalog field '<field>' contains illegal control character (\\t/\\n/\\r)",
      "invalid catalog meta: residencyGroup: group <group> is not declared (declared: z13-large-gpu)",
      "invalid catalog meta: <path>: <message>",
      "--meta=",
      "exits 1",
      "no `catalog add:` prefix",
      "an empty repo or file",
      "HF lookup",
    ]) {
      expect(s, needle).toContain(needle);
    }

    const writeBody = enclosingBody(catalogSrc, "async function writeCuratedEntry(");
    expect(writeBody).toContain("process.stderr.write(`${result.error}\\n`)");

    const addBody = enclosingBody(writerSrc, "export async function addCurated(");
    const findByRelAt = addBody.indexOf("findByRel(rel)");
    const resolveClassAt = addBody.indexOf("resolveClass(");
    const validateClassAt = addBody.indexOf("validateClass(");
    const findIllegalFieldAt = addBody.indexOf("findIllegalField(");
    const curatedMetaAt = addBody.indexOf("CuratedMeta.strict()");
    expect(findByRelAt).toBeGreaterThanOrEqual(0);
    expect(resolveClassAt).toBeGreaterThan(findByRelAt);
    expect(validateClassAt).toBeGreaterThan(resolveClassAt);
    expect(findIllegalFieldAt).toBeGreaterThan(validateClassAt);
    expect(curatedMetaAt).toBeGreaterThan(findIllegalFieldAt);

    expect(RESIDENCY_GROUPS.map((group) => group.name)).toEqual(["z13-large-gpu"]);
  });

  test("T6: positional count, help and success output are documented and pinned", () => {
    const s = section();
    for (const needle of [
      "fewer than two",
      "exits 0",
      "Added curated entry to <file>",
      "id=<id>",
      "model=<rel>",
    ]) {
      expect(s, needle).toContain(needle);
    }
    expect(s).toContain(
      "fewer than two positional arguments it prints the catalog usage on stdout, and the command exits 1",
    );

    const runAddBody = enclosingBody(catalogSrc, "async function runAdd(");
    expect(runAddBody).toContain("parsed.positionals.length < 2");
    expect(runAddBody).toContain("process.stdout.write(USAGE)");
    expect(flat(runAddBody)).toMatch(
      /parsed\.positionals\.length < 2\) \{ process\.stdout\.write\(USAGE\); return 1; \}/,
    );
  });
});
