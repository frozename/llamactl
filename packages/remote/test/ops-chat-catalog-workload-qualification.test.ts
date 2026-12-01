// Part of #518: Ops Chat catalog.list and workload.list flag experimental and degraded rels
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import { router } from "../src/router.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { parseModelHost, saveModelHost } from "../src/workload/modelhost-store.js";
import { parseWorkload, saveWorkload } from "../src/workload/store.js";

const CATALOG_TOOL = "llamactl.catalog.list";
const WORKLOAD_TOOL = "llamactl.workload.list";
const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const OTHER_REL =
  BUILTIN_CATALOG.find(
    (candidate) => candidate.rel !== EXP_REL && candidate.qualification?.stage !== "experimental",
  )?.rel ?? "missing-non-experimental-rel.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

type CatalogRow = {
  rel: string;
  qualificationStage?: string;
  [key: string]: unknown;
};

type WorkloadRow = {
  name: string;
  rel: string;
  qualificationStage?: string;
  [key: string]: unknown;
};

const originalEnv = { ...process.env };
let root = "";
let runtimeDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-catalog-workload-qualification-"));
  runtimeDir = join(root, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: join(root, "dev"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(root, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(root, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "curated-models.tsv"),
    LLAMACTL_OPS_CHAT_AUDIT: join(root, "ops-chat", "audit.jsonl"),
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LLAMACTL_CONFIG: join(root, "config-missing"),
  });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  rmSync(root, { recursive: true, force: true });
  root = "";
  runtimeDir = "";
});

function workloadsDir(): string {
  return join(root, "workloads");
}

function qualificationFile(): string {
  return join(root, "qualification-overrides.tsv");
}

function writeLines(file: string, lines: readonly string[]): void {
  writeFileSync(file, lines.length === 0 ? "" : `${lines.join("\n")}\n`, "utf8");
}

function qualificationLine(
  rel: string,
  action: "pin" | "freeze" | "applied",
  stage: string,
): string {
  return [rel, action, stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeLines(qualificationFile(), lines);
}

function modelRunYaml(name: string, targetKind: "rel" | "alias", targetValue: string): string {
  return `
apiVersion: llamactl/v1
kind: ModelRun
metadata:
  name: ${name}
spec:
  node: coordinator
  target:
    kind: ${targetKind}
    value: ${targetValue}
`;
}

function modelHostYaml(name: string, rel: string): string {
  return `
apiVersion: llamactl/v1
kind: ModelHost
metadata:
  name: ${name}
spec:
  engine: omlx
  node: coordinator
  enabled: true
  binary: /usr/bin/omlx
  endpoint:
    host: 127.0.0.1
    port: 8094
  hostedModels:
    - rel: ${rel}
`;
}

async function runOperatorTool(
  name: string,
  toolArguments: Record<string, unknown> = {},
): Promise<unknown> {
  const caller = router.createCaller({});
  const res = await caller.operatorRunTool({
    name,
    arguments: toolArguments,
    dryRun: false,
  });
  expect(res.ok).toBe(true);
  return res.result;
}

async function runCatalog(toolArguments: Record<string, unknown> = {}): Promise<CatalogRow[]> {
  return (await runOperatorTool(CATALOG_TOOL, toolArguments)) as CatalogRow[];
}

async function runWorkloadList(): Promise<WorkloadRow[]> {
  return (await runOperatorTool(WORKLOAD_TOOL)) as WorkloadRow[];
}

function rowByRel<Row extends { rel: string }>(rows: readonly Row[], rel: string): Row {
  const row = rows.find((candidate) => candidate.rel === rel);
  expect(row, `row for ${rel}`).toBeDefined();
  if (row === undefined) throw new Error(`unreachable: row for ${rel}`);
  return row;
}

function rowByName(rows: readonly WorkloadRow[], name: string): WorkloadRow {
  const row = rows.find((candidate) => candidate.name === name);
  expect(row, `workload row ${name}`).toBeDefined();
  if (row === undefined) throw new Error(`unreachable: workload row ${name}`);
  return row;
}

describe("Ops Chat catalog.list and workload.list qualification stages", () => {
  test("fixture guard: BUILTIN_CATALOG marks EXP_REL experimental", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);

    expect(entry).toBeDefined();
    expect(entry?.qualification?.stage).toBe("experimental");
    expect(OTHER_REL).not.toBe("missing-non-experimental-rel.gguf");
  });

  test("R1: catalog.list flags the builtin experimental row", async () => {
    const rows = await runCatalog();

    expect(rowByRel(rows, EXP_REL).qualificationStage).toBe("experimental");
  });

  test("R2: catalog.list flags a pinned degraded row", async () => {
    writeQualificationRows([qualificationLine(OTHER_REL, "pin", "degraded")]);

    const rows = await runCatalog();

    expect(rowByRel(rows, OTHER_REL).qualificationStage).toBe("degraded");
  });

  test("R3: catalog.list scope builtin keeps count and order while flagging", async () => {
    const caller = router.createCaller({});
    const expected = await caller.catalogList("builtin");

    const rows = await runCatalog({ scope: "builtin" });

    expect(rowByRel(rows, EXP_REL).qualificationStage).toBe("experimental");
    expect(rows.map((row) => row.rel)).toEqual(expected.map((row) => row.rel));
  });

  test("R4: workload.list flags a ModelRun targeting the experimental rel", async () => {
    saveWorkload(parseWorkload(modelRunYaml("exp-run", "rel", EXP_REL)), workloadsDir());

    const rows = await runWorkloadList();

    expect(rowByName(rows, "exp-run").qualificationStage).toBe("experimental");
  });

  test("R5: workload.list flags a ModelHost whose hosted rel is pinned degraded", async () => {
    writeQualificationRows([qualificationLine(OTHER_REL, "pin", "degraded")]);
    saveModelHost(parseModelHost(modelHostYaml("degraded-host", OTHER_REL)), workloadsDir());

    const rows = await runWorkloadList();

    expect(rowByName(rows, "degraded-host").qualificationStage).toBe("degraded");
  });

  test("R6: pin validated suppresses experimental while pin degraded wins", async () => {
    writeQualificationRows([
      qualificationLine(EXP_REL, "pin", "validated"),
      qualificationLine(OTHER_REL, "pin", "degraded"),
    ]);
    saveWorkload(parseWorkload(modelRunYaml("validated-exp-run", "rel", EXP_REL)), workloadsDir());
    saveWorkload(
      parseWorkload(modelRunYaml("degraded-other-run", "rel", OTHER_REL)),
      workloadsDir(),
    );

    const catalogRows = await runCatalog();
    expect(rowByRel(catalogRows, OTHER_REL).qualificationStage).toBe("degraded");
    expect("qualificationStage" in rowByRel(catalogRows, EXP_REL)).toBe(false);

    const workloadRows = await runWorkloadList();
    expect(rowByName(workloadRows, "degraded-other-run").qualificationStage).toBe("degraded");
    expect("qualificationStage" in rowByName(workloadRows, "validated-exp-run")).toBe(false);
  });

  test("G1: an unflagged catalog row stays byte-identical to the procedure row", async () => {
    const caller = router.createCaller({});
    const expected = await caller.catalogList("all");

    const rows = await runCatalog();

    expect(JSON.stringify(rowByRel(rows, OTHER_REL))).toBe(
      JSON.stringify(rowByRel(expected, OTHER_REL)),
    );
  });

  test("G2: an unflagged ModelRun row stays byte-identical to the procedure row", async () => {
    saveWorkload(parseWorkload(modelRunYaml("plain-run", "rel", OTHER_REL)), workloadsDir());
    const caller = router.createCaller({});
    const expected = await caller.workloadList();

    const rows = await runWorkloadList();

    expect(JSON.stringify(rowByName(rows, "plain-run"))).toBe(
      JSON.stringify(rowByName(expected, "plain-run")),
    );
  });

  test("G3: an empty workloads dir returns an empty workload.list array", async () => {
    mkdirSync(workloadsDir(), { recursive: true });

    expect(await runWorkloadList()).toEqual([]);
  });

  test("G4: an alias target is not flagged as its resolved catalog rel", async () => {
    writeQualificationRows([qualificationLine(EXP_REL, "pin", "experimental")]);
    saveWorkload(parseWorkload(modelRunYaml("alias-run", "alias", "best")), workloadsDir());

    const rows = await runWorkloadList();
    const row = rowByName(rows, "alias-run");

    expect(row.rel).toBe("best");
    expect("qualificationStage" in row).toBe(false);
  });
});
