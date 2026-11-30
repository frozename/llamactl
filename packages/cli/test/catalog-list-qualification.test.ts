// Part of #518: catalog list --json flags experimental and degraded rels
import { catalog, env as envMod, type schemas, workloadRuntime } from "@llamactl/core";
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { runCatalog } from "../src/commands/catalog.js";
import { __resetTestSeams, __setTestSeams, resetGlobals, setGlobals } from "../src/dispatcher.js";
import {
  captureProcessStreams,
  makeTempRuntime,
  parseJsonArray,
  requireRecord,
  runCli,
} from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";

describe("#518 catalog list qualification flags", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  beforeEach(() => {
    temp = makeTempRuntime();
  });

  afterEach(() => {
    temp.cleanup();
  });

  function pinStage(rel: string, stage: string): void {
    const pin = runCli(["qualification", "pin", rel, stage, "--reason", "t"], temp.env);
    expect(pin.code).toBe(0);
  }

  function listJson(scope?: string): Record<string, unknown>[] {
    const list = runCli(["catalog", "list", ...(scope ? [scope] : []), "--json"], temp.env);
    expect(list.code).toBe(0);
    return parseJsonArray(list.stdout).map(requireRecord);
  }

  function rowFor(rows: Record<string, unknown>[], rel: string): Record<string, unknown> {
    const row = rows.find((candidate) => candidate["rel"] === rel);
    expect(row).toBeDefined();
    if (row === undefined) throw new Error(`missing catalog row ${rel}`);
    return row;
  }

  test("marks a catalog-experimental rel with qualificationStage in json", () => {
    const rows = listJson();
    const plain = rowFor(rows, PLAIN);
    expect(Object.hasOwn(plain, "qualification")).toBe(false);
    expect(Object.hasOwn(plain, "qualificationStage")).toBe(false);

    expect(rowFor(rows, GLM)["qualificationStage"]).toBe("experimental");
  });

  test("marks an override-degraded rel with qualificationStage in json", () => {
    pinStage(PLAIN, "degraded");

    const rows = listJson();
    expect(rowFor(rows, PLAIN)["qualificationStage"]).toBe("degraded");
  });

  test("uses override stages without rewriting catalog qualification meta", () => {
    pinStage(GLM, "candidate");
    pinStage(PLAIN, "experimental");

    const rows = listJson();
    const glm = rowFor(rows, GLM);
    expect(Object.hasOwn(glm, "qualificationStage")).toBe(false);
    expect(glm["qualification"]).toEqual({ stage: "experimental" });

    expect(rowFor(rows, PLAIN)["qualificationStage"]).toBe("experimental");
  });

  test("documents qualificationStage in catalog help", () => {
    const help = runCli(["catalog", "--help"], temp.env);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("list [all|builtin|custom] [--json|--tsv]");
    expect(help.stdout).toContain("qualificationStage");
  });

  describe("guards", () => {
    test("the tsv output stays unchanged by qualification pins", () => {
      pinStage(PLAIN, "degraded");

      const list = runCli(["catalog", "list"], temp.env);
      expect(list.code).toBe(0);
      expect(list.stdout).not.toContain("qualificationStage");
      expect(list.stdout).not.toContain("degraded");
      expect(list.stdout.trim().split("\n")).toHaveLength(21);
    });

    test("the custom scope filter still returns an empty json array", () => {
      expect(listJson("custom")).toEqual([]);
    });
  });

  describe("remote --node rows", () => {
    let listCalls: string[];

    afterEach(() => {
      __resetTestSeams();
      resetGlobals();
    });

    test("a --node list stays unannotated even when the local stage map flags the rel", async () => {
      pinStage(PLAIN, "degraded");
      const local = workloadRuntime.catalogQualificationStages(envMod.resolveEnv(temp.env));
      expect(local.get(GLM)).toBe("experimental");
      expect(local.get(PLAIN)).toBe("degraded");

      const remoteRows = catalog
        .listCatalog("builtin")
        .filter((row) => row.rel === GLM || row.rel === PLAIN)
        .map((row): schemas.CuratedModel & { installed: boolean } => ({ ...row, installed: true }));
      expect(remoteRows).toHaveLength(2);

      listCalls = [];
      const cfg = configSchema.freshConfig();
      cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
      const mockClient = {
        catalogList: {
          // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the tRPC procedure.
          query: async (scope: string) => {
            listCalls.push(scope);
            return remoteRows;
          },
        },
      } as unknown as NodeClient;
      __setTestSeams({ config: cfg, nodeClient: mockClient });
      setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });

      const savedEnv = { ...process.env };
      Object.assign(process.env, temp.env);
      let out: { result: number; stdout: string; stderr: string };
      try {
        out = await captureProcessStreams(() => runCatalog(["list", "--json"]));
      } finally {
        for (const key of Object.keys(process.env)) {
          if (!(key in savedEnv)) Reflect.deleteProperty(process.env, key);
        }
        Object.assign(process.env, savedEnv);
      }

      expect(out.result).toBe(0);
      expect(out.stderr).toBe("");
      expect(listCalls).toEqual(["all"]);
      const rows = parseJsonArray(out.stdout).map(requireRecord);
      expect(rows).toHaveLength(2);
      for (const rel of [GLM, PLAIN]) {
        const row = rowFor(rows, rel);
        expect(Object.hasOwn(row, "qualificationStage"), rel).toBe(false);
        expect(row["installed"], rel).toBe(true);
      }
      expect(rowFor(rows, GLM)["qualification"]).toEqual({ stage: "experimental" });
    });
  });
});
