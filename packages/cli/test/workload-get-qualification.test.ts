// Part of frozename/llamactl#518: get workloads flags experimental and degraded rels
import { workloadSchema, workloadStore } from "@llamactl/remote";
import { ModelHostManifestSchema } from "@llamactl/remote/workload/modelhost-schema";
import { saveModelHost } from "@llamactl/remote/workload/modelhost-store";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  runGet,
} from "../src/commands/workload.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GEMMA = "gemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf";
const PLAIN = "fake-org/fake-model.gguf";
const MLX = "mlx-community/Qwen3-8B-MLX-4bit";

const EXPERIMENTAL_LINE =
  "qualification: modelrun/exp-run is experimental (served only on an exact model pin)";
const DEGRADED_LINE =
  "qualification: modelhost/deg-host is degraded (served but ranked behind healthy routes)";

type WorkloadSeams = Parameters<typeof __setWorkloadTestSeams>[0];
type NodeClientFactory = NonNullable<WorkloadSeams["getNodeClientByName"]>;

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-get-qualification-"));
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = join(tmp, "qualification-overrides.tsv");
  Reflect.deleteProperty(process.env, "LOCAL_AI_CUSTOM_CATALOG_FILE");
  mkdirSync(process.env["LLAMACTL_WORKLOADS_DIR"], { recursive: true });
  mkdirSync(process.env["LOCAL_AI_RUNTIME_DIR"], { recursive: true });
});

afterEach(() => {
  __resetWorkloadTestSeams();
  process.env = { ...originalEnv };
  rmSync(tmp, { recursive: true, force: true });
});

function withCapturedIo<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const stdoutOrig = process.stdout.write.bind(process.stdout);
  const stderrOrig = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };

  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  return fn()
    .then((result) => ({ result, stdout, stderr }))
    .finally(() => {
      process.stdout.write = stdoutOrig;
      process.stderr.write = stderrOrig;
    });
}

function writeGatewayRun(name: string, rel: string): void {
  workloadStore.saveWorkload(
    workloadSchema.ModelRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name },
      spec: { node: "gw-node", target: { kind: "rel", value: rel }, gateway: true },
    }),
  );
}

function writeHost(name: string, rel: string, port: number): void {
  saveModelHost(
    ModelHostManifestSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name },
      spec: {
        engine: "omlx",
        node: "local",
        binary: join(tmp, "omlx"),
        endpoint: { host: "127.0.0.1", port },
        hostedModels: [{ rel }],
        extraArgs: [],
      },
    }),
  );
}

function writeRemoteHost(name: string, node: string, rel: string, port: number): void {
  saveModelHost(
    ModelHostManifestSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name },
      spec: {
        engine: "omlx",
        node,
        binary: join(tmp, "omlx"),
        endpoint: { host: "127.0.0.1", port },
        hostedModels: [{ rel }],
        extraArgs: [],
      },
    }),
  );
}

function writeOverrides(rows: { rel: string; action: "pin" | "applied"; stage: string }[]): void {
  writeFileSync(
    join(tmp, "qualification-overrides.tsv"),
    rows
      .map(
        (row) => `${row.rel}\t${row.action}\t${row.stage}\ttest\tget flag\t2026-11-29T00:00:00Z\n`,
      )
      .join(""),
  );
}

interface GetRow {
  kind: string;
  name: string;
  node: string;
  phase: string;
  rel: string;
  qualificationStage?: string;
}

function parseRows(stdout: string): GetRow[] {
  return JSON.parse(stdout) as GetRow[];
}

function requireRow(rows: GetRow[], name: string): GetRow {
  const row = rows.find((r) => r.name === name);
  expect(row, `row ${name}`).toBeDefined();
  return row!;
}

function requireLine(lines: string[], prefix: string): string {
  const line = lines.find((l) => l.startsWith(prefix));
  expect(line, `line starting ${prefix}`).toBeDefined();
  return line!;
}

test("R1: json flags an experimental catalog rel on a gateway ModelRun", async () => {
  writeGatewayRun("exp-run", GLM);

  const { result, stdout } = await withCapturedIo(() => runGet(["workloads", "--json"]));

  expect(result).toBe(0);
  expect(requireRow(parseRows(stdout), "exp-run").qualificationStage).toBe("experimental");
});

test("R2: json flags a pin-degraded rel on a ModelHost", async () => {
  writeHost("deg-host", GEMMA, 8121);
  writeOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);

  const { result, stdout } = await withCapturedIo(() => runGet(["workloads", "--json"]));

  expect(result).toBe(0);
  expect(requireRow(parseRows(stdout), "deg-host").qualificationStage).toBe("degraded");
});

test("R3: json flags an applied-degraded rel on a ModelHost", async () => {
  writeHost("deg-host", GEMMA, 8121);
  writeOverrides([{ rel: GEMMA, action: "applied", stage: "degraded" }]);

  const { result, stdout } = await withCapturedIo(() => runGet(["workloads", "--json"]));

  expect(result).toBe(0);
  expect(requireRow(parseRows(stdout), "deg-host").qualificationStage).toBe("degraded");
});

test("R4: text prints exact qualification lines after the table in row order", async () => {
  writeGatewayRun("exp-run", GLM);
  writeHost("deg-host", GEMMA, 8121);
  writeOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);

  const { result, stdout } = await withCapturedIo(() => runGet(["workloads"]));

  expect(result).toBe(0);
  const lines = stdout.split("\n");
  const qualificationLines = lines.filter((line) => line.startsWith("qualification:"));
  expect(qualificationLines).toEqual([EXPERIMENTAL_LINE, DEGRADED_LINE]);
  const rowIndexes = lines.flatMap((line, index) =>
    /^(?:exp-run|deg-host)\s/.test(line) ? [index] : [],
  );
  expect(rowIndexes).toHaveLength(2);
  const lastTableRowIndex = Math.max(...rowIndexes);
  expect(lines.indexOf(EXPERIMENTAL_LINE)).toBeGreaterThan(lastTableRowIndex);
  expect(lines.indexOf(DEGRADED_LINE)).toBeGreaterThan(lastTableRowIndex);
  expect(lines.indexOf(EXPERIMENTAL_LINE)).toBeLessThan(lines.indexOf(DEGRADED_LINE));
});

test("R6: text prints qualification lines after the unreachable notes", async () => {
  writeGatewayRun("exp-run", GLM);
  writeRemoteHost("far-host", "far-node", MLX, 8125);
  const client = {
    modelHostStatus: {
      query: (): Promise<never> => Promise.reject(new Error("connect ECONNREFUSED far-node")),
    },
  };
  __setWorkloadTestSeams({
    getNodeClientByName: (() => client) as unknown as NodeClientFactory,
    nodeQueryTimeoutMs: 1_000,
  });

  const { result, stdout } = await withCapturedIo(() => runGet(["workloads"]));

  expect(result).toBe(0);
  const lines = stdout.split("\n");
  const unreachableIndex = lines.findIndex((line) =>
    line.startsWith("unreachable: modelhost/far-host on node far-node"),
  );
  expect(unreachableIndex).toBeGreaterThan(-1);
  const experimentalIndex = lines.indexOf(EXPERIMENTAL_LINE);
  expect(experimentalIndex).toBeGreaterThan(-1);
  expect(experimentalIndex).toBeGreaterThan(unreachableIndex);
});

test("R5: get workloads help documents the json field and text lines", async () => {
  const { result, stdout } = await withCapturedIo(() => runGet(["workloads", "--help"]));

  expect(result).toBe(0);
  expect(stdout).toContain("'qualification:'");
  expect(stdout).toContain("qualificationStage");
});

test("G1: unflagged rows carry no json field and no text qualification lines", async () => {
  writeGatewayRun("plain-run", PLAIN);
  writeHost("plain-host", MLX, 8122);

  const jsonRun = await withCapturedIo(() => runGet(["workloads", "--json"]));

  expect(jsonRun.result).toBe(0);
  const rows = parseRows(jsonRun.stdout);
  expect("qualificationStage" in requireRow(rows, "plain-run")).toBe(false);
  expect("qualificationStage" in requireRow(rows, "plain-host")).toBe(false);

  const textRun = await withCapturedIo(() => runGet(["workloads"]));

  expect(textRun.result).toBe(0);
  expect(textRun.stdout.split("\n").filter((line) => line.startsWith("qualification:"))).toEqual(
    [],
  );
});

test("G2: a validated pin wins over an applied degraded row and stays unflagged", async () => {
  writeHost("pin-host", GEMMA, 8124);
  writeOverrides([
    { rel: GEMMA, action: "applied", stage: "degraded" },
    { rel: GEMMA, action: "pin", stage: "validated" },
  ]);

  const jsonRun = await withCapturedIo(() => runGet(["workloads", "--json"]));

  expect(jsonRun.result).toBe(0);
  expect("qualificationStage" in requireRow(parseRows(jsonRun.stdout), "pin-host")).toBe(false);

  const textRun = await withCapturedIo(() => runGet(["workloads"]));

  expect(textRun.result).toBe(0);
  expect(textRun.stdout.split("\n").filter((line) => line.startsWith("qualification:"))).toEqual(
    [],
  );
});

test("G3: a flagged neighbour does not mark an unflagged ModelHost", async () => {
  writeHost("deg-host", GEMMA, 8121);
  writeHost("second-host", MLX, 8123);
  writeOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);

  const jsonRun = await withCapturedIo(() => runGet(["workloads", "--json"]));

  expect(jsonRun.result).toBe(0);
  expect("qualificationStage" in requireRow(parseRows(jsonRun.stdout), "second-host")).toBe(false);

  const textRun = await withCapturedIo(() => runGet(["workloads"]));

  expect(textRun.result).toBe(0);
  expect(
    textRun.stdout
      .split("\n")
      .filter((line) => line.startsWith("qualification:") && line.includes("second-host")),
  ).toEqual([]);
});

test("G4: flagged rows leave the table header and columns unchanged", async () => {
  writeGatewayRun("exp-run", GLM);
  writeHost("deg-host", GEMMA, 8121);
  writeOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);

  const { result, stdout } = await withCapturedIo(() => runGet(["workloads"]));

  expect(result).toBe(0);
  const lines = stdout.split("\n");
  expect(lines[0]).toMatch(/^NAME +NODE +KIND +PHASE +REL$/);
  expect(requireLine(lines, "exp-run")).toMatch(
    /^exp-run +gw-node +modelrun +Pending +GLM-5\.3-Flash/,
  );
  expect(requireLine(lines, "deg-host")).toMatch(
    /^deg-host +local +modelhost +Stopped +gemma-4-31B/,
  );
});

test("G5: an empty store still prints the empty-workloads message", async () => {
  const { result, stdout } = await withCapturedIo(() => runGet(["workloads"]));

  expect(result).toBe(0);
  expect(stdout).toBe("No workloads registered.\n");
});
