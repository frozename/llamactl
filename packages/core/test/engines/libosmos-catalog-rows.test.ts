// Part of #557
// The built-in catalog rows that name the libosmos arm are the rels an osmos
// ModelHost gets mounted with, so each one has to be a rel the adapter accepts
// and stay inside the osmos dialect surface: the dialect families osmos-api
// serves, its text-only capability surface, and no chat-template/tool-call
// dialect claim, because the adapter owns every osmos flag and refuses
// anything else.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

import type { ModelHostSpecForEngine } from "../../src/engines/types.js";
import type { CuratedModel } from "../../src/schemas.js";

import { BUILTIN_CATALOG, findByRel } from "../../src/catalog.js";
import { libosmosEngine } from "../../src/engines/libosmos.js";
import { LIBOSMOS_PROXY_CAPABILITIES } from "../../src/routing/capabilities.js";
import { mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

// The dialect families named by the libosmos capability contract in
// src/routing/capabilities.ts: what the osmos build actually serves.
const OS_DIALECT_FAMILIES: readonly string[] = ["deepseek41", "qwen4exp"];
const TEMPLATE_DIALECT_KEYS = ["chatTemplate", "reasoningFormat", "toolCallFormat"] as const;
const PACK_MAX_BYTES = 63;
const SHARD_RE = /-(\d{5})-of-\d{5}\.gguf$/;

const tmp = mkdtempSync(join(tmpdir(), "libosmos-catalog-rows-"));
const binary = join(tmp, "osmos-api");
writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(tmp, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function enginesOf(row: CuratedModel): readonly string[] {
  return row.runtime?.engines ?? [];
}

function osmosRows(rows: readonly CuratedModel[]): CuratedModel[] {
  return rows.filter((row) => enginesOf(row).includes("libosmos"));
}

function rowById(id: string): CuratedModel {
  const row = BUILTIN_CATALOG.find((candidate) => candidate.id === id);
  if (row === undefined) throw new Error(`missing builtin catalog row: ${id}`);
  return row;
}

/**
 * Rows that claim the libosmos arm but sit outside the dialect surface:
 * a family osmos-api does not serve, a non-text class, or a runtime dialect
 * override the arm has no flag for.
 */
function dialectOffenders(rows: readonly CuratedModel[]): string[] {
  const offenders: string[] = [];
  for (const row of rows) {
    if (!OS_DIALECT_FAMILIES.includes(row.family)) {
      offenders.push(`${row.id}: family ${row.family} is not an osmos dialect`);
    }
    if (row.class === "multimodal") {
      offenders.push(`${row.id}: class multimodal is outside the text-only osmos surface`);
    }
    for (const key of TEMPLATE_DIALECT_KEYS) {
      if (row.runtime?.[key] !== undefined) {
        offenders.push(`${row.id}: runtime.${key} names a dialect osmos-api cannot take`);
      }
    }
  }
  return offenders;
}

/**
 * Rels the libosmos adapter would refuse: not a `.gguf`, escaping the models
 * dir, a pack outside 1-63 bytes, or a split model named by something other
 * than its first shard.
 */
function relOffenders(rows: readonly CuratedModel[]): string[] {
  const offenders: string[] = [];
  for (const row of rows) {
    const base = basename(row.rel);
    if (!base.endsWith(".gguf")) {
      offenders.push(`${row.id}: ${row.rel} is not a .gguf file`);
      continue;
    }
    if (isAbsolute(row.rel) || row.rel.split("/").includes("..")) {
      offenders.push(`${row.id}: ${row.rel} escapes the models dir`);
      continue;
    }
    const packBytes = Buffer.byteLength(base.slice(0, base.length - ".gguf".length), "utf8");
    if (packBytes < 1 || packBytes > PACK_MAX_BYTES) {
      offenders.push(`${row.id}: pack is ${String(packBytes)} bytes, libosmos allows 63`);
      continue;
    }
    const shard = SHARD_RE.exec(base);
    if (shard !== null && (shard[1] ?? "") !== "00001") {
      offenders.push(`${row.id}: ${base} names shard ${shard[1] ?? "?"}, not the first shard`);
    }
  }
  return offenders;
}

function specFor(row: CuratedModel): ModelHostSpecForEngine {
  return {
    engine: "libosmos",
    binary,
    endpoint: { host: "127.0.0.1", port: 8085 },
    hostedModels: [{ rel: row.rel }],
    extraArgs: ["--max-context", "65536"],
    timeoutSeconds: 60,
  };
}

const IQ1_S = rowById("deepseek41-flash-1017-ud-iq1s");
const IQ1_M = rowById("deepseek41-flash-1017-ud-iq1m");
const IQ1_S_REL =
  "DeepSeek-V4.1-Flash-1017-GGUF-unsloth/2688c0c3/UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf";
const IQ1_M_REL =
  "DeepSeek-V4.1-Flash-1017-GGUF-unsloth/2688c0c3/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";

describe("#557 libosmos catalog rows", () => {
  test("L1: exactly the two deepseek41 rows name the libosmos arm", () => {
    const rows = osmosRows(BUILTIN_CATALOG);
    expect(rows.map((row) => row.id)).toEqual([
      "deepseek41-flash-1017-ud-iq1s",
      "deepseek41-flash-1017-ud-iq1m",
    ]);
    expect(rows.map((row) => row.rel)).toEqual([IQ1_S_REL, IQ1_M_REL]);
    for (const row of rows) {
      expect(enginesOf(row)).toEqual(["llamacpp", "libosmos"]);
      expect(row.runtime?.minBuild).toBe("b11870");
    }
  });

  test("L1: no glm53 row claims the libosmos arm", () => {
    const glm53 = BUILTIN_CATALOG.filter((row) => row.family === "glm53");
    expect(glm53.length).toBeGreaterThan(0);
    expect(osmosRows(glm53).map((row) => row.id)).toEqual([]);
  });

  test("L2: every libosmos row speaks an osmos dialect on a text-only surface", () => {
    expect(dialectOffenders(osmosRows(BUILTIN_CATALOG))).toEqual([]);
    expect(LIBOSMOS_PROXY_CAPABILITIES.modalities).toEqual(["text"]);
    for (const row of osmosRows(BUILTIN_CATALOG)) {
      expect(OS_DIALECT_FAMILIES).toContain(row.family);
      expect(row.class).not.toBe("multimodal");
      for (const key of TEMPLATE_DIALECT_KEYS) {
        expect(row.runtime?.[key]).toBeUndefined();
      }
    }
  });

  test("L2 control: a glm53 family row on the same rel is a dialect offender", () => {
    const offender: CuratedModel = { ...IQ1_S, id: "control-glm53-same-rel", family: "glm53" };
    expect(dialectOffenders([offender])).toEqual([
      "control-glm53-same-rel: family glm53 is not an osmos dialect",
    ]);
  });

  test("L2 control: a multimodal class and a template dialect are offenders", () => {
    const multimodal: CuratedModel = {
      ...IQ1_M,
      id: "control-multimodal",
      class: "multimodal",
    };
    expect(dialectOffenders([multimodal])).toEqual([
      "control-multimodal: class multimodal is outside the text-only osmos surface",
    ]);

    const templated: CuratedModel = {
      ...IQ1_M,
      id: "control-chat-template",
      runtime: {
        engines: ["llamacpp", "libosmos"],
        minBuild: "b11870",
        chatTemplate: "deepseek-v4",
      },
    };
    expect(dialectOffenders([templated])).toEqual([
      "control-chat-template: runtime.chatTemplate names a dialect osmos-api cannot take",
    ]);
  });

  test("L3: every libosmos row rel is adapter-valid and names its first shard", () => {
    const rows = osmosRows(BUILTIN_CATALOG);
    expect(relOffenders(rows)).toEqual([]);
    for (const row of rows) {
      expect(basename(row.rel)).toMatch(/-00001-of-00005\.gguf$/);
      expect(libosmosEngine.validateSpec(specFor(row))).toEqual({ ok: true });
    }
  });

  test("L3 control: a later shard of the same split rel is refused", () => {
    const later: CuratedModel = {
      ...IQ1_S,
      id: "control-second-shard",
      rel: IQ1_S_REL.replaceAll("-00001-of-", "-00002-of-"),
    };
    expect(relOffenders([later])).toEqual([
      "control-second-shard: DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00002-of-00005.gguf names shard 00002, not the first shard",
    ]);
    const result = libosmosEngine.validateSpec(specFor(later));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("requires the first shard of a split model");
    }
  });

  test("L3 control: an escaping rel, a non-gguf rel and an over-long pack are refused", () => {
    const escaping: CuratedModel = { ...IQ1_S, id: "control-escape", rel: "../escape.gguf" };
    expect(relOffenders([escaping])).toEqual([
      "control-escape: ../escape.gguf escapes the models dir",
    ]);
    const escapingResult = libosmosEngine.validateSpec(specFor(escaping));
    expect(escapingResult.ok).toBe(false);
    if (!escapingResult.ok) {
      expect(escapingResult.error).toContain("escapes models dir");
    }

    const notGguf: CuratedModel = {
      ...IQ1_M,
      id: "control-safetensors",
      rel: "model/model.safetensors",
    };
    expect(relOffenders([notGguf])).toEqual([
      "control-safetensors: model/model.safetensors is not a .gguf file",
    ]);
    const notGgufResult = libosmosEngine.validateSpec(specFor(notGguf));
    expect(notGgufResult.ok).toBe(false);
    if (!notGgufResult.ok) {
      expect(notGgufResult.error).toContain("requires a .gguf model");
    }

    const longPack: CuratedModel = {
      ...IQ1_M,
      id: "control-long-pack",
      rel: `DeepSeek-V4.1-Flash-1017-GGUF-unsloth/${"d".repeat(70)}.gguf`,
    };
    expect(relOffenders([longPack])).toEqual([
      "control-long-pack: pack is 70 bytes, libosmos allows 63",
    ]);
    const longPackResult = libosmosEngine.validateSpec(specFor(longPack));
    expect(longPackResult.ok).toBe(false);
    if (!longPackResult.ok) {
      expect(longPackResult.error).toContain("model pack must be 1-63 bytes");
    }
  });

  test("L4: each libosmos rel joins back to its own row exactly once", () => {
    const rels = BUILTIN_CATALOG.map((row) => row.rel);
    expect(new Set(rels).size).toBe(rels.length);
    for (const row of osmosRows(BUILTIN_CATALOG)) {
      expect(findByRel(row.rel, { scope: "builtin" })?.id).toBe(row.id);
    }
  });
});
