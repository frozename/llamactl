import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { findByRel, listCatalog, parseCatalogRow, readCustomCatalog } from "../src/catalog.js";
import { addCurated } from "../src/catalogWriter.js";
import { RESIDENCY_GROUPS } from "../src/residency/lifecycle.js";
import { existsSync, readFileSync, writeFileSync } from "../src/safe-fs.js";
import { envForTemp, makeTempRuntime } from "./helpers.js";

const REL = "Group-Trim-GGUF/group-trim-Q4.gguf";
const VALID_REL = "Group-Trim-GGUF/group-trim-valid.gguf";
const REPO = "acme/Group-Trim-GGUF";

function catalogRow(meta: Record<string, unknown>, rel = REL): string {
  return [
    "group-trim-q4",
    "Group Trim Q4",
    "custom",
    "general",
    "candidate",
    rel,
    REPO,
    "gguf",
    JSON.stringify(meta),
  ].join("\t");
}

function catalogRowWithoutMeta(rel = VALID_REL): string {
  return [
    "group-trim-valid",
    "Group Trim Valid",
    "custom",
    "general",
    "candidate",
    rel,
    REPO,
    "gguf",
  ].join("\t");
}

describe("catalog residencyGroup normalization (#517)", () => {
  let temp: ReturnType<typeof makeTempRuntime>;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [k, v] of Object.entries(envForTemp(temp))) {
      if (v !== undefined) process.env[k] = v;
    }
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) Reflect.deleteProperty(process.env, key);
    }
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    temp.cleanup();
  });

  const customCatalogFile = (): string => {
    const file = envForTemp(temp)["LOCAL_AI_CUSTOM_CATALOG_FILE"];
    expect(file).toBeDefined();
    if (file === undefined) throw new Error("LOCAL_AI_CUSTOM_CATALOG_FILE missing");
    return file;
  };

  test("N1: parseCatalogRow trims a declared residency group", () => {
    expect(
      RESIDENCY_GROUPS.some((group) => group.name === "z13-large-gpu" && group.exclusive),
    ).toBe(true);

    const parsed = parseCatalogRow(catalogRow({ residencyGroup: " z13-large-gpu " }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.entry.residencyGroup).toBe("z13-large-gpu");
  });

  test("N2: custom catalog lookups return the trimmed residency group", () => {
    const file = join(temp.devStorage, "padded-residency-group.tsv");
    writeFileSync(file, `${catalogRow({ residencyGroup: " z13-large-gpu " })}\n`);

    expect(findByRel(REL, { customCatalogFile: file })?.residencyGroup).toBe("z13-large-gpu");
    expect(readCustomCatalog(file)[0]?.residencyGroup).toBe("z13-large-gpu");
  });

  test("N3: whitespace-only residency groups are invalid and skipped with a warning", () => {
    const parsed = parseCatalogRow(catalogRow({ residencyGroup: "   " }));
    expect(parsed.ok).toBe(false);

    const file = join(temp.devStorage, "whitespace-residency-group.tsv");
    writeFileSync(file, `${catalogRow({ residencyGroup: "   " })}\n${catalogRowWithoutMeta()}\n`);

    const calls: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((...args: unknown[]) => {
      calls.push(String(args[0]));
      return true;
    });
    let rows: ReturnType<typeof readCustomCatalog>;
    try {
      rows = readCustomCatalog(file);
    } finally {
      spy.mockRestore();
    }

    expect(rows).toHaveLength(1);
    expect(rows[0]?.rel).toBe(VALID_REL);
    expect(rows[0]?.residencyGroup).toBeUndefined();
    expect(
      calls.some((message) =>
        message.includes(`llamactl: skipping invalid catalog row in ${file}:1 rel=${REL} (`),
      ),
    ).toBe(true);
  });

  test("N4: addCurated normalizes residencyGroup before validating and writing", async () => {
    const result = await addCurated({
      repo: REPO,
      fileOrRel: "group-trim-Q4.gguf",
      class: "general",
      meta: { residencyGroup: " z13-large-gpu " },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.entry.residencyGroup).toBe("z13-large-gpu");

    const readBack = listCatalog("custom").find((entry) => entry.rel === REL);
    expect(readBack?.residencyGroup).toBe("z13-large-gpu");

    const raw = readFileSync(customCatalogFile(), "utf8");
    expect(raw).toContain('"residencyGroup":"z13-large-gpu"');
    expect(raw).not.toContain('"residencyGroup":" z13-large-gpu "');
  });

  test("guard G1: an empty residencyGroup stays invalid", () => {
    const parsed = parseCatalogRow(catalogRow({ residencyGroup: "" }));
    expect(parsed.ok).toBe(false);
  });

  test("guard G2: addCurated rejects whitespace-only residencyGroup before writing", async () => {
    const result = await addCurated({
      repo: REPO,
      fileOrRel: "group-trim-Q4.gguf",
      class: "general",
      meta: { residencyGroup: "   " },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("invalid catalog meta: residencyGroup");
    expect(existsSync(customCatalogFile())).toBe(false);
  });

  test("guard G3: unpadded declared groups parse unchanged and undeclared names stay refused", async () => {
    const parsed = parseCatalogRow(catalogRow({ residencyGroup: "z13-large-gpu" }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.entry.residencyGroup).toBe("z13-large-gpu");

    const result = await addCurated({
      repo: REPO,
      fileOrRel: "group-trim-Q4.gguf",
      class: "general",
      meta: { residencyGroup: " z13-large " },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("is not declared");
  });
});
