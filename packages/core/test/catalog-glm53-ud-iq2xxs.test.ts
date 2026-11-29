// Part of #557: catalog row for the GLM-5.3-Flash UD-IQ2_XXS rel hosted by the G-H1 HIP arms
import { describe, expect, test } from "bun:test";

import { BUILTIN_CATALOG, findByRel, formatCatalogRow, parseCatalogRow } from "../src/catalog.js";

const REL = "GLM-5.3-Flash-GGUF/UD-IQ2_XXS/GLM-5.3-Flash-UD-IQ2_XXS-00001-of-00004.gguf";

describe("catalog glm53-flash-ud-iq2xxs row (#557)", () => {
  test("resolves the UD-IQ2_XXS rel to the builtin row id", () => {
    expect(findByRel(REL, { scope: "builtin" })?.id).toBe("glm53-flash-ud-iq2xxs");
  });

  test("pins the row metadata for the G-H1 HIP arm", () => {
    const row = findByRel(REL, { scope: "builtin" });
    expect(row).not.toBeNull();
    if (row === null) return;

    expect(row.family).toBe("glm53");
    expect(row.class).toBe("reasoning");
    expect(row.scope).toBe("candidate");
    expect(row.repo).toBe("unsloth/GLM-5.3-Flash-GGUF");
    expect(row.format).toBe("gguf");
    expect(row.qualification?.stage).toBe("experimental");
    expect(row.residencyGroup).toBe("z13-large-gpu");
    expect(row.contextMax).toBe(1048576);
    expect(row.runtime).toStrictEqual({
      engines: ["llamacpp"],
      minBuild: "b12206",
    });
    expect(row.availability).toBeUndefined();
    expect(row.memory).toBeUndefined();
    expect(row.license).toBeUndefined();
  });

  test("sits immediately after glm53-flash-a4e3s in the builtin catalog", () => {
    const anchorIndex = BUILTIN_CATALOG.findIndex((row) => row.id === "glm53-flash-a4e3s");
    const rowIndex = BUILTIN_CATALOG.findIndex((row) => row.id === "glm53-flash-ud-iq2xxs");

    expect(anchorIndex).toBeGreaterThanOrEqual(0);
    expect(rowIndex).toBe(anchorIndex + 1);
    expect(BUILTIN_CATALOG[rowIndex + 1]?.id).toBe("deepseek41-flash-1017-ud-iq1s");
  });

  test("uses the plain repo-basename rel layout and a five-digit shard suffix", () => {
    const row = findByRel(REL, { scope: "builtin" });
    expect(row).not.toBeNull();
    if (row === null) return;

    expect(row.rel.split("/")[0]).toBe(row.repo.split("/").pop());
    expect(row.rel).toMatch(/-00001-of-\d{5}\.gguf$/);
  });

  test("round-trips as a parseable nine-column catalog line", () => {
    const row = findByRel(REL, { scope: "builtin" });
    expect(row).not.toBeNull();
    if (row === null) return;

    const line = formatCatalogRow(row);
    expect(line.split("\t")).toHaveLength(9);
    const parsed = parseCatalogRow(line);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.entry).toStrictEqual({ ...row });
    expect(formatCatalogRow(parsed.entry)).toBe(line);
  });

  test("exposes the residency group read by sandbox launch, keep-alive and launch-gate", () => {
    expect(findByRel(REL, { scope: "builtin" })?.residencyGroup).toBe("z13-large-gpu");
  });
});
