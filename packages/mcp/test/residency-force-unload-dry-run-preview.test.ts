// Part of #284
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  CompatibilityCallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import { createResidencyLeases, setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import {
  createSessionRefcounts,
  type SessionRefcounts,
  setSessionRefcountRegistry,
} from "@llamactl/core/residency/sessions";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { saveWorkload } from "../../remote/src/workload/store.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.forceUnload";

let runtimeDir = "";
let auditDir = "";
let nowMs = 1_000;
let reg: SessionRefcounts;
let leases: ReturnType<typeof createResidencyLeases>;
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-runtime-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-audit-"));
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(runtimeDir, "preset-overrides.tsv"),
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    LLAMACTL_WORKLOADS_DIR: join(runtimeDir, "workloads"),
    LLAMACTL_EMBERSYNTH_CONFIG: join(runtimeDir, "embersynth.yaml"),
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_MCP_PIPELINES_DIR: join(runtimeDir, "mcp-pipelines"),
  });
  nowMs = 1_000;
  reg = createSessionRefcounts({ idleTimeoutMs: 60_000, now: () => nowMs });
  setSessionRefcountRegistry(reg);
  leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
});

afterEach(() => {
  setSessionRefcountRegistry(null);
  setResidencyLeaseRegistry(null);
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

async function connected(): Promise<{ client: Client; server: McpServer }> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

function parsedText(result: unknown): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

type GuardedToolResult =
  | CallToolResult
  | CompatibilityCallToolResult
  | { isError: boolean; content: { type: string; text: string }[] };

function guardedCallTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<GuardedToolResult> {
  return client.callTool({ name, arguments: args }).then(
    (result) => result,
    (err: unknown) => ({ isError: true, content: [{ type: "text", text: String(err) }] }),
  );
}

function bindIdle(sessionId: string, workload: string): void {
  const acquired = reg.acquire(sessionId, workload);
  if (!acquired.ok) throw new Error(`acquire failed: ${acquired.reason}`);
  reg.release(sessionId, acquired.generation);
}

function seedModelRunFixture(): void {
  saveWorkload(
    {
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name: "gemma4-run-a", labels: {}, annotations: {} },
      spec: {
        node: "local",
        enabled: true,
        target: { kind: "rel", value: "acme/model-run.gguf" },
        extraArgs: [],
        workers: [],
        restartPolicy: "Always",
        resources: { expectedMemoryGiB: 12 },
        endpoint: { host: "127.0.0.1", port: 8183 },
        timeoutSeconds: 60,
        gateway: false,
        allowExternalBind: false,
      },
    },
    join(runtimeDir, "workloads"),
  );
}

describe("llamactl.residency.forceUnload dry-run preview (#284)", () => {
  test("P1 unknown workload returns the typed refusal", async () => {
    seedModelRunFixture();
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      workload: "ghost-run",
      reason: "drill",
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    const parsed = parsedText(result);
    expect(parsed["ok"]).toBe(false);
    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["reason"]).toBe("UnknownWorkload");
    expect(parsed["workload"]).toBe("ghost-run");
  });

  test("P2 no lease registry returns Unavailable", async () => {
    seedModelRunFixture();
    setResidencyLeaseRegistry(null);
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      workload: "gemma4-run-a",
      reason: "drill",
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    const parsed = parsedText(result);
    expect(parsed["ok"]).toBe(false);
    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["reason"]).toBe("Unavailable");
    expect(String(parsed["detail"])).toContain("no residency lease registry installed");
  });

  test("P3 success previews leases and sessions without mutating them", async () => {
    seedModelRunFixture();
    const acquired = leases.acquire("gemma4-run-a");
    if (!acquired.ok) throw new Error(`acquire failed: ${acquired.reason}`);
    const lease = acquired.lease;
    bindIdle("s1", "gemma4-run-a");
    const before = leases.snapshot("gemma4-run-a");
    expect(before.active).toHaveLength(1);
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      workload: "gemma4-run-a",
      reason: "drill",
      dryRun: true,
      confirm: true,
    });

    expect(result.isError).toBeFalsy();
    const parsed = parsedText(result);
    expect(parsed["ok"]).toBe(true);
    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["kind"]).toBe("modelrun");
    expect(parsed["source"]).toBe("operator");
    expect(parsed["reason"]).toBe("drill");
    expect(parsed["currentEpoch"]).toBe(before.epoch);
    expect(parsed["wouldRevoke"]).toEqual(before.active);
    expect(parsed["wouldReleaseSessions"]).toEqual(["s1"]);
    expect(lease.signal.aborted).toBe(false);
    expect(leases.snapshot("gemma4-run-a").phase).toBe("open");
    expect(reg.activeSessions("gemma4-run-a")).toEqual(["s1"]);
  });

  test("P4 draining workload returns DrainInProgress and preserves the drain", async () => {
    seedModelRunFixture();
    const drain = leases.beginDrain("gemma4-run-a");
    if (!drain.ok) throw new Error(`beginDrain failed: ${drain.reason}`);
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      workload: "gemma4-run-a",
      reason: "drill",
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    const parsed = parsedText(result);
    expect(parsed["ok"]).toBe(false);
    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["reason"]).toBe("DrainInProgress");
    expect(leases.snapshot("gemma4-run-a").phase).toBe("draining");
  });

  test("P5 already unloaded workload returns AlreadyUnloaded", async () => {
    seedModelRunFixture();
    const drain = leases.beginDrain("gemma4-run-a");
    if (!drain.ok) throw new Error(`beginDrain failed: ${drain.reason}`);
    const committed = leases.commitUnload(drain.token, { force: true, reason: "x" });
    expect(committed.ok).toBe(true);
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      workload: "gemma4-run-a",
      reason: "drill",
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    const parsed = parsedText(result);
    expect(parsed["ok"]).toBe(false);
    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["reason"]).toBe("AlreadyUnloaded");
  });

  test("P6 a session-listing failure returns Unavailable without sessionsDetail", async () => {
    seedModelRunFixture();
    setSessionRefcountRegistry({
      ...reg,
      activeSessions: () => {
        throw new Error("boom");
      },
    });
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      workload: "gemma4-run-a",
      reason: "drill",
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    const parsed = parsedText(result);
    expect(parsed["ok"]).toBe(false);
    expect(parsed["dryRun"]).toBe(true);
    expect(parsed["reason"]).toBe("Unavailable");
    expect(String(parsed["detail"])).toContain("could not list sessions");
    expect(String(parsed["detail"])).toContain("boom");
    expect("sessionsDetail" in parsed).toBe(false);
  });
});
