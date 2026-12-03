// Part of #518: MCP workload.list flags experimental and degraded rels
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_CATALOG } from "../../core/src/catalog.js";
import {
  type ModelHostManifest,
  ModelHostManifestSchema,
} from "../../remote/src/workload/modelhost-schema.js";
import { saveModelHost } from "../../remote/src/workload/modelhost-store.js";
import { saveWorkload } from "../../remote/src/workload/store.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const EXP_REL = "GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf";
const UPDATED_AT = "2026-01-01T00:00:00Z";

type RestartPolicy = "Always" | "OnFailure" | "Never";

interface WorkloadRow {
  name: string;
  kind: "ModelRun" | "ModelHost";
  node: string;
  rel: string;
  gateway: boolean;
  restartPolicy: RestartPolicy;
  status: null;
  qualificationStage?: string;
}

interface WorkloadListResult {
  count: number;
  workloads: WorkloadRow[];
}

let runtimeDir = "";
let auditDir = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-runtime-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-audit-"));
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(runtimeDir, "preset-overrides.tsv"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(runtimeDir, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(runtimeDir, "curated-models.tsv"),
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    LLAMACTL_WORKLOADS_DIR: join(runtimeDir, "workloads"),
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_MCP_PIPELINES_DIR: join(runtimeDir, "mcp-pipelines"),
  });
});

afterEach(() => {
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

function connected(): Promise<{ client: Client; server: McpServer }> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  void client.connect(clientTransport);
  return Promise.resolve({ client, server });
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

async function listWorkloads(): Promise<WorkloadListResult> {
  const { client, server } = await connected();
  const result = await client.callTool({
    name: "llamactl.workload.list",
    arguments: {},
  });
  await server.close();
  await client.close();
  return JSON.parse(textOf(result)) as WorkloadListResult;
}

function workloadsDir(): string {
  return join(runtimeDir, "workloads");
}

function saveModelRun(name: string, rel: string, port: number, node = "local"): void {
  saveWorkload(
    {
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name, labels: {}, annotations: {} },
      spec: {
        node,
        enabled: true,
        target: { kind: "rel", value: rel },
        extraArgs: [],
        workers: [],
        restartPolicy: "Always",
        resources: { expectedMemoryGiB: 12 },
        endpoint: { host: "127.0.0.1", port },
        timeoutSeconds: 60,
        gateway: false,
        allowExternalBind: false,
      },
    },
    workloadsDir(),
  );
}

function saveModelHostWithRels(name: string, rels: readonly string[], port: number): void {
  saveModelHost(
    {
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name, labels: {} },
      spec: {
        engine: "omlx",
        node: "local",
        enabled: true,
        binary: "/usr/local/bin/omlx",
        endpoint: { host: "127.0.0.1", port },
        hostedModels: rels.map((rel) => ({ rel })),
        extraArgs: [],
        restartPolicy: "Always",
        timeoutSeconds: 60,
      },
    },
    workloadsDir(),
  );
}

function qualificationLine(
  rel: string,
  action: "pin" | "freeze" | "applied",
  stage: string,
): string {
  return [rel, action, stage, "op", "bench regressed", UPDATED_AT].join("\t");
}

function writeQualificationRows(lines: readonly string[]): void {
  writeFileSync(join(runtimeDir, "qualification-overrides.tsv"), `${lines.join("\n")}\n`, "utf8");
}

function row(
  name: string,
  kind: "ModelRun" | "ModelHost",
  rel: string,
  gateway = false,
): WorkloadRow {
  return {
    name,
    kind,
    node: "local",
    rel,
    gateway,
    restartPolicy: "Always",
    status: null,
  };
}

function hasQualificationStage(value: WorkloadRow | undefined): boolean {
  return value !== undefined && "qualificationStage" in value;
}

// Sub A caps hostedModels at one row, while G3 pins the row-key behavior for
// the multi-model shape. Bypassing validation inside that one guard is the
// only way to persist the future shape without changing production code.
async function withoutModelHostValidation<T>(fn: () => Promise<T>): Promise<T> {
  const schema = ModelHostManifestSchema as unknown as {
    parse: (value: unknown) => ModelHostManifest;
  };
  const originalParse = schema.parse;
  schema.parse = (value: unknown): ModelHostManifest => value as ModelHostManifest;
  try {
    return await fn();
  } finally {
    schema.parse = originalParse;
  }
}

describe("llamactl.workload.list qualificationStage", () => {
  test("sanity: EXP_REL fixture remains a builtin experimental catalog rel", () => {
    const entry = BUILTIN_CATALOG.find((candidate) => candidate.rel === EXP_REL);
    expect(entry?.qualification?.stage).toBe("experimental");
  });

  test("W1: flags a ModelRun pinned degraded as degraded", async () => {
    saveModelRun("deg-run", "acme/deg.gguf", 8181);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await listWorkloads();

    expect(parsed).toEqual({
      count: 1,
      workloads: [
        { ...row("deg-run", "ModelRun", "acme/deg.gguf"), qualificationStage: "degraded" },
      ],
    });
  });

  test("W2: flags the builtin experimental catalog stage without an override file", async () => {
    saveModelRun("exp-run", EXP_REL, 8181);

    const parsed = await listWorkloads();

    expect(parsed).toEqual({
      count: 1,
      workloads: [{ ...row("exp-run", "ModelRun", EXP_REL), qualificationStage: "experimental" }],
    });
  });

  test("W3: flags a ModelHost whose first hosted rel applied experimental", async () => {
    saveModelHostWithRels("exp-host", ["acme/host-exp.gguf"], 8182);
    writeQualificationRows([qualificationLine("acme/host-exp.gguf", "applied", "experimental")]);

    const parsed = await listWorkloads();

    expect(parsed).toEqual({
      count: 1,
      workloads: [
        {
          ...row("exp-host", "ModelHost", "acme/host-exp.gguf"),
          qualificationStage: "experimental",
        },
      ],
    });
  });

  test("W4: a freeze-only override leaves the builtin experimental row flagged", async () => {
    saveModelRun("frozen-exp-run", EXP_REL, 8181);
    writeQualificationRows([qualificationLine(EXP_REL, "freeze", "")]);

    const parsed = await listWorkloads();

    expect(parsed).toEqual({
      count: 1,
      workloads: [
        { ...row("frozen-exp-run", "ModelRun", EXP_REL), qualificationStage: "experimental" },
      ],
    });
  });

  test("W5: mixed rows stay sorted with the key only on experimental or degraded rows", async () => {
    saveModelRun("z-degraded-run", "acme/deg.gguf", 8181);
    saveModelRun("a-plain-run", "acme/plain.gguf", 8182);
    saveModelHostWithRels("m-exp-host", [EXP_REL], 8183);
    writeQualificationRows([qualificationLine("acme/deg.gguf", "pin", "degraded")]);

    const parsed = await listWorkloads();

    expect(parsed).toEqual({
      count: 3,
      workloads: [
        row("a-plain-run", "ModelRun", "acme/plain.gguf"),
        { ...row("m-exp-host", "ModelHost", EXP_REL), qualificationStage: "experimental" },
        { ...row("z-degraded-run", "ModelRun", "acme/deg.gguf"), qualificationStage: "degraded" },
      ],
    });
    expect(hasQualificationStage(parsed.workloads[0])).toBe(false);
    expect(hasQualificationStage(parsed.workloads[1])).toBe(true);
    expect(hasQualificationStage(parsed.workloads[2])).toBe(true);
  });

  test("W6: advertises qualificationStage in the tool description", async () => {
    const { client, server } = await connected();
    const list = await client.listTools();
    await server.close();
    await client.close();

    const tool = list.tools.find((candidate) => candidate.name === "llamactl.workload.list");
    expect(tool?.description ?? "").toContain("qualificationStage");
  });

  test("G1 guard: non-experimental pin stages and unstaged rels keep the exact base shape", async () => {
    saveModelRun("candidate-run", "acme/candidate.gguf", 8181);
    saveModelRun("production-run", "acme/production.gguf", 8182);
    saveModelRun("unstaged-run", "acme/unstaged.gguf", 8183);
    saveModelRun("validated-run", "acme/validated.gguf", 8184);
    writeQualificationRows([
      qualificationLine("acme/candidate.gguf", "pin", "candidate"),
      qualificationLine("acme/production.gguf", "pin", "production"),
      qualificationLine("acme/validated.gguf", "pin", "validated"),
    ]);

    const parsed = await listWorkloads();

    expect(parsed).toEqual({
      count: 4,
      workloads: [
        row("candidate-run", "ModelRun", "acme/candidate.gguf"),
        row("production-run", "ModelRun", "acme/production.gguf"),
        row("unstaged-run", "ModelRun", "acme/unstaged.gguf"),
        row("validated-run", "ModelRun", "acme/validated.gguf"),
      ],
    });
    for (const workload of parsed.workloads) expect(hasQualificationStage(workload)).toBe(false);
  });

  test("G2 guard: a later pin wins over applied experimental in either file order", async () => {
    const lines = [
      qualificationLine("acme/pinned.gguf", "applied", "experimental"),
      qualificationLine("acme/pinned.gguf", "pin", "validated"),
    ];
    for (const reverse of [false, true]) {
      rmSync(workloadsDir(), { recursive: true, force: true });
      writeQualificationRows(reverse ? [...lines].reverse() : lines);
      saveModelRun("pin-run", "acme/pinned.gguf", 8181);

      const parsed = await listWorkloads();

      expect(parsed).toEqual({
        count: 1,
        workloads: [row("pin-run", "ModelRun", "acme/pinned.gguf")],
      });
      expect(hasQualificationStage(parsed.workloads[0])).toBe(false);
    }
  });

  test("G3 guard: a later hosted model does not flag the row keyed by the first rel", async () => {
    await withoutModelHostValidation(async () => {
      saveModelHostWithRels("multi-host", ["acme/plain.gguf", EXP_REL], 8181);

      const parsed = await listWorkloads();

      expect(parsed).toEqual({
        count: 1,
        workloads: [row("multi-host", "ModelHost", "acme/plain.gguf")],
      });
      expect(hasQualificationStage(parsed.workloads[0])).toBe(false);
    });
  });
});
