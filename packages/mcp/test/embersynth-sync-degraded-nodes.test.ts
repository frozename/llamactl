import type { Config } from "@llamactl/core/config/schema";

import { qualificationOverrides } from "@llamactl/core";
import { saveConfig } from "@llamactl/core/config/kubeconfig";
import { benchHistoryFields } from "@llamactl/core/schemas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadEmbersynthConfig } from "../../remote/src/config/embersynth.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { registerEmbersynthTools } from "../src/tools/embersynth.js";

// RED pins for #518: sync must tell operators which generated fusion nodes
// fell back to a degraded rel, while keeping the key absent otherwise.

const DEGRADED_REL = "deg.gguf";
const HEALTHY_REL = "ok.gguf";
const UPDATED_AT = "2026-04-01T00:00:00Z";

let tmpDir = "";
let savedEnv: NodeJS.ProcessEnv = {};

const kubeconfigPath = (): string => join(tmpDir, "kubeconfig");
const runtimeDir = (): string => join(tmpDir, "runtime");
const benchHistoryPath = (): string => join(runtimeDir(), "llama-bench-history.tsv");
const overridesPath = (): string => join(tmpDir, "overrides.tsv");
const configPath = (): string => join(tmpDir, "embersynth.yaml");
const auditDir = (): string => join(tmpDir, "audit");

beforeEach(() => {
  savedEnv = { ...process.env };
  tmpDir = mkdtempSync(join(tmpdir(), "llamactl-embersynth-sync-degraded-"));
  process.env["DEV_STORAGE"] = tmpDir;
  process.env["LLAMACTL_CONFIG"] = kubeconfigPath();
  process.env["LLAMACTL_SIRIUS_PROVIDERS"] = join(tmpDir, "sirius-providers.yaml");
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir();
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmpDir, "absent-catalog.tsv");
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = overridesPath();
  process.env["LLAMACTL_EMBERSYNTH_CONFIG"] = configPath();
  process.env["LLAMACTL_MCP_AUDIT_DIR"] = auditDir();
  writeKubeconfig();
  writeBenchRows([
    { machine: "gpu1", rel: DEGRADED_REL, genTs: "90" },
    { machine: "gpu2", rel: HEALTHY_REL, genTs: "40" },
  ]);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, savedEnv);
  rmSync(tmpDir, { recursive: true, force: true });
});

function cfgWith(): Config {
  return {
    apiVersion: "llamactl/v1",
    kind: "Config",
    currentContext: "default",
    contexts: [{ name: "default", cluster: "home", user: "me", defaultNode: "local" }],
    clusters: [
      {
        name: "home",
        nodes: [
          { name: "gpu1", endpoint: "https://gpu1.lan:7843" },
          { name: "gpu2", endpoint: "https://gpu2.lan:7843" },
        ],
      },
    ],
    users: [{ name: "me", token: "agent-bearer" }],
  };
}

function writeKubeconfig(): void {
  saveConfig(cfgWith(), kubeconfigPath());
}

function benchRow(seed: { machine: string; rel: string; genTs: string }): string {
  return [
    UPDATED_AT,
    seed.machine,
    seed.rel,
    "text",
    "8192",
    "b1",
    "p",
    seed.genTs,
    "100",
    "",
  ].join("\t");
}

function writeBenchRows(rows: readonly { machine: string; rel: string; genTs: string }[]): void {
  mkdirSync(runtimeDir(), { recursive: true });
  const body = [benchHistoryFields.join("\t"), ...rows.map(benchRow)].join("\n");
  writeFileSync(benchHistoryPath(), `${body}\n`, "utf8");
}

function stageDegradedRel(
  action: "pin" | "applied",
  stage: "candidate" | "validated" | "degraded" = "degraded",
): void {
  qualificationOverrides.writeQualificationOverride(
    overridesPath(),
    {
      rel: DEGRADED_REL,
      action,
      stage,
      author: "ops",
      reason: "#518 sync fixture",
    },
    UPDATED_AT,
  );
}

async function connected(): Promise<Client> {
  const server = new McpServer({ name: "test-embersynth-sync", version: "0.0.0" });
  registerEmbersynthTools(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

function rawText(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

function textOf(result: unknown): Record<string, unknown> {
  return JSON.parse(rawText(result)) as Record<string, unknown>;
}

async function callSync(dryRun: boolean): Promise<Record<string, unknown>> {
  const client = await connected();
  const result = await client.callTool({
    name: "llamactl.embersynth.sync",
    arguments: { dryRun },
  });
  return textOf(result);
}

function auditLines(): Record<string, unknown>[] {
  if (!existsSync(auditDir())) return [];
  const out: Record<string, unknown>[] = [];
  for (const file of readdirSync(auditDir()).filter((name) => name.startsWith("llamactl-"))) {
    for (const line of readFileSync(join(auditDir(), file), "utf8").trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

function keysOf(value: Record<string, unknown>): string[] {
  return Object.keys(value).sort();
}

function expectNoDegradedNodes(parsed: Record<string, unknown>): void {
  expect("degradedNodes" in parsed).toBe(false);
}

describe("llamactl.embersynth.sync degradedNodes", () => {
  test("R1: dry-run reports only the node whose modelId fell back to a degraded rel", async () => {
    stageDegradedRel("pin");

    const parsed = await callSync(true);

    expect(parsed["degradedNodes"]).toEqual([{ id: "agent-gpu1", modelId: DEGRADED_REL }]);
    const degradedNodes = parsed["degradedNodes"] as { id: string; modelId: string }[] | undefined;
    expect(degradedNodes?.map((node) => node.id) ?? []).not.toContain("agent-gpu2");
    expect(existsSync(configPath())).toBe(false);
  });

  test("R2: wet sync reports degradedNodes and writes the demoted node priority", async () => {
    stageDegradedRel("pin");

    const parsed = await callSync(false);

    expect(parsed["ok"]).toBe(true);
    expect(parsed["degradedNodes"]).toEqual([{ id: "agent-gpu1", modelId: DEGRADED_REL }]);
    expect(existsSync(configPath())).toBe(true);
    const written = loadEmbersynthConfig(configPath());
    const gpu1 = written?.nodes.find((node) => node.id === "agent-gpu1");
    expect(gpu1?.priority).toBe(9);
  });

  test("R3: an applied degraded row also flags the fallback node", async () => {
    stageDegradedRel("applied");

    const parsed = await callSync(true);

    expect(parsed["degradedNodes"]).toEqual([{ id: "agent-gpu1", modelId: DEGRADED_REL }]);
  });

  test("R4: a degraded pin in the runtime-dir default overrides file flags the fallback node", async () => {
    // LOCAL_AI_QUALIFICATION_OVERRIDES_FILE is read from process.env no
    // matter which env reaches the stage reader, so only the runtime-dir
    // default file proves sync resolves stages from the live environment.
    Reflect.deleteProperty(process.env, "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE");
    qualificationOverrides.writeQualificationOverride(
      join(runtimeDir(), "qualification-overrides.tsv"),
      { rel: DEGRADED_REL, action: "pin", stage: "degraded", author: "ops", reason: "#518 R4" },
      UPDATED_AT,
    );

    const parsed = await callSync(false);

    expect(parsed["degradedNodes"]).toEqual([{ id: "agent-gpu1", modelId: DEGRADED_REL }]);
    const written = loadEmbersynthConfig(configPath());
    const gpu1 = written?.nodes.find((node) => node.id === "agent-gpu1");
    expect(gpu1?.modelId).toBe(DEGRADED_REL);
    expect(gpu1?.priority).toBe(9);
  });

  test("G1: no staged rels keeps degradedNodes omitted and preserves the sync key contract", async () => {
    const dry = await callSync(true);

    expectNoDegradedNodes(dry);
    expect(keysOf(dry)).toEqual([
      "dryRun",
      "nodes",
      "path",
      "priorExists",
      "profiles",
      "syntheticModels",
    ]);

    const wet = await callSync(false);

    expectNoDegradedNodes(wet);
    expect(keysOf(wet)).toEqual(["nodes", "ok", "path", "profiles", "syntheticModels"]);
  });

  test("G2: a faster degraded row does not flag a node when a healthy row wins its modelId", async () => {
    writeBenchRows([
      { machine: "gpu1", rel: DEGRADED_REL, genTs: "90" },
      { machine: "gpu1", rel: HEALTHY_REL, genTs: "40" },
      { machine: "gpu2", rel: HEALTHY_REL, genTs: "35" },
    ]);
    stageDegradedRel("pin");

    const parsed = await callSync(false);

    expectNoDegradedNodes(parsed);
    const written = loadEmbersynthConfig(configPath());
    const gpu1 = written?.nodes.find((node) => node.id === "agent-gpu1");
    expect(gpu1?.modelId).toBe(HEALTHY_REL);
  });

  test("G3: validated and candidate pins do not flag degradedNodes", async () => {
    for (const stage of ["validated", "candidate"] as const) {
      stageDegradedRel("pin", stage);

      const parsed = await callSync(true);

      expectNoDegradedNodes(parsed);
    }
  });

  test("G4: a flagged wet run keeps degradedNodes out of the audit result", async () => {
    stageDegradedRel("pin");

    await callSync(false);

    const lines = auditLines();
    expect(lines).toHaveLength(1);
    const auditResult = lines[0]?.["result"];
    expect(auditResult).toEqual({ path: configPath(), nodes: 2, profiles: 5 });
    expect("degradedNodes" in (auditResult as Record<string, unknown>)).toBe(false);
  });
});
