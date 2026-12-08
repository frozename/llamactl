// Part of #519: residency policy evictions can reach the MCP server as a
// thrown TRPCError rather than a resolved status payload (the ModelHost apply
// path throws its bare apply error). Pin the message mapping without importing
// @trpc/server into the MCP package: TRPCError extends Error and carries the
// router's result.error in .message.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { router } from "@llamactl/remote";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";
import * as mutations from "../src/tools/mutations.js";

let runtimeDir = "";
let auditDir = "";
const originalEnv = { ...process.env };
let restoreCaller: (() => void) | null = null;

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-apply-thrown-residency-"));
  auditDir = join(runtimeDir, "audit");
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: runtimeDir,
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMACTL_CONFIG: join(runtimeDir, "config"),
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    LLAMACTL_WORKLOADS_DIR: join(runtimeDir, "workloads"),
    LLAMACTL_MCP_PIPELINES_DIR: join(runtimeDir, "mcp-pipelines"),
  });
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  restoreCaller?.();
  restoreCaller = null;
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
});

type WorkloadApplyThrownResidencyRefusalFn = (thrown: unknown) => {
  reason: string;
  message: string;
} | null;

const fn = (mutations as Record<string, unknown>)["workloadApplyThrownResidencyRefusal"];
const transition = "2026-01-02T03:04:05.000Z";

function thrownResidencyRefusalAdapter(): WorkloadApplyThrownResidencyRefusalFn {
  expect(typeof fn).toBe("function");
  return fn as WorkloadApplyThrownResidencyRefusalFn;
}

function evictRefusalMessage(why: string): string {
  return `refusing to evict 'old-run': ${why}; no eviction, stop, or start was attempted`;
}

const MIN_RESIDENCY_WHY =
  "it has been ready for 12s, under the node's minResidencySeconds of 600; retry in 588s";
const MIN_RESIDENCY_UNKNOWN_WHY =
  "its residency readiness could not be verified (store read failed: disk; retry (EIO))";
const COOLDOWN_WHY =
  "the node's last profile switch was 30s ago, under the node's switchCooldownSeconds of 300; retry in 270s";
const COOLDOWN_UNKNOWN_WHY =
  "its node's last profile switch could not be verified (residencyStatus read timed out)";

const MIN_RESIDENCY_MESSAGE = evictRefusalMessage(MIN_RESIDENCY_WHY);
const MIN_RESIDENCY_UNKNOWN_MESSAGE = evictRefusalMessage(MIN_RESIDENCY_UNKNOWN_WHY);
const COOLDOWN_MESSAGE = evictRefusalMessage(COOLDOWN_WHY);
const COOLDOWN_UNKNOWN_MESSAGE = evictRefusalMessage(COOLDOWN_UNKNOWN_WHY);

const THROWN_RESIDENCY_CASES = [
  { reason: "EvictMinResidency", message: MIN_RESIDENCY_MESSAGE },
  { reason: "EvictMinResidencyUnknown", message: MIN_RESIDENCY_UNKNOWN_MESSAGE },
  { reason: "EvictCooldown", message: COOLDOWN_MESSAGE },
  { reason: "EvictCooldownUnknown", message: COOLDOWN_UNKNOWN_MESSAGE },
] as const;

const MODEL_RUN_YAML = [
  "apiVersion: llamactl/v1",
  "kind: ModelRun",
  "metadata:",
  "  name: new-run",
  "  annotations:",
  "    llamactl.io/evict: old-run",
  "spec:",
  "  node: local",
  "  target:",
  "    kind: rel",
  "    value: GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf",
  "",
].join("\n");

const MODEL_HOST_YAML = [
  "apiVersion: llamactl/v1",
  "kind: ModelHost",
  "metadata:",
  "  name: new-host",
  "  annotations:",
  "    llamactl.io/evict: old-run",
  "spec:",
  "  engine: llamacpp",
  "  node: local",
  "  binary: llama-server",
  "  endpoint:",
  "    host: 127.0.0.1",
  "    port: 8099",
  "  hostedModels:",
  "    - rel: GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf",
  "",
].join("\n");

// The registered tool builds its caller via router.createCaller({}) at call
// time, so stubbing createCaller swaps in a canned workloadApply result or
// rejection without a real node or manifest store.
function stubCreateCaller(workloadApply: () => Promise<unknown>): void {
  const spy = spyOn(router, "createCaller").mockImplementation(((): {
    workloadApply: () => Promise<unknown>;
  } => ({
    workloadApply,
  })) as unknown as typeof router.createCaller);
  restoreCaller = (): void => {
    spy.mockRestore();
  };
}

function stubWorkloadApplyRejects(message: string): void {
  stubCreateCaller((): Promise<unknown> => Promise.reject(new Error(message)));
}

function stubWorkloadApplyResolves(payload: unknown): void {
  stubCreateCaller((): Promise<unknown> => Promise.resolve(payload));
}

async function connected(): Promise<{ client: Client; server: McpServer }> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

async function callWetApply(yaml: string): Promise<unknown> {
  const { client, server } = await connected();
  try {
    return await client
      .callTool({
        name: "llamactl.workload.apply",
        arguments: { yaml, dryRun: false },
      })
      .catch((error: unknown) => ({ thrown: error }));
  } finally {
    await server.close();
    await client.close();
  }
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

function parseToolJson(result: unknown): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(textOf(result));
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function auditLines(): Record<string, unknown>[] {
  if (!existsSync(auditDir)) return [];
  const out: Record<string, unknown>[] = [];
  for (const f of readdirSync(auditDir).filter((name) => name.startsWith("llamactl-"))) {
    for (const line of readFileSync(join(auditDir, f), "utf8").trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

function isThrownResult(result: unknown): boolean {
  return typeof result === "object" && result !== null && "thrown" in result;
}

function applyPayload(args: {
  action: string;
  phase: string;
  serverPid: number | null;
  endpoint: string | null;
  conditions: Record<string, unknown>[];
}): Record<string, unknown> {
  return {
    action: args.action,
    path: "/tmp/w1.yaml",
    status: {
      phase: args.phase,
      serverPid: args.serverPid,
      endpoint: args.endpoint,
      lastTransitionTime: transition,
      conditions: args.conditions,
    },
    name: "w1",
    node: "n1",
  };
}

// Matches what evictRefusalResult in packages/remote/src/workload/apply.ts
// writes when the apply target is a fresh placement (action "pending").
function pendingRefusalPayload(reason: string, message?: string): Record<string, unknown> {
  const condition: Record<string, unknown> = {
    type: "Applied",
    status: "False",
    reason,
    lastTransitionTime: transition,
  };
  if (message !== undefined) condition["message"] = message;
  return applyPayload({
    action: "pending",
    phase: "Failed",
    serverPid: null,
    endpoint: null,
    conditions: [condition],
  });
}

function functionBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start === -1) return "";
  const rest = src.slice(start);
  const end = rest.indexOf("\n}\n");
  return end === -1 ? rest : rest.slice(0, end + 3);
}

describe("#519 MCP workload.apply thrown residency policy refusal", () => {
  // Kills: treating a thrown eviction refusal as an opaque internal error
  // instead of recognizing the same four residency policy reasons the resolved
  // status-payload path already maps.
  test("R1 thrown residency policy messages map to their policy reasons", () => {
    const workloadApplyThrownResidencyRefusal = thrownResidencyRefusalAdapter();

    for (const { reason, message } of THROWN_RESIDENCY_CASES) {
      expect(workloadApplyThrownResidencyRefusal(new Error(message))).toEqual({
        reason,
        message: `workloadApply refused by the residency policy (${reason}): ${message}`,
      });
    }
  });

  // Kills: catching only the resolved EvictRefused status payload while a
  // thrown router error still reaches the model as raw internal-error text.
  test("R2 the registered tool maps a thrown EvictCooldown refusal", async () => {
    stubWorkloadApplyRejects(COOLDOWN_MESSAGE);

    const result = await callWetApply(MODEL_RUN_YAML);

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(parseToolJson(result)).toEqual({
      ok: false,
      code: "apply_refused",
      error: `workloadApply refused by the residency policy (EvictCooldown): ${COOLDOWN_MESSAGE}`,
    });

    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      tool: "llamactl.workload.apply",
      dryRun: false,
      input: { dryRun: false, bytes: MODEL_RUN_YAML.length },
      result: {
        ok: false,
        code: "apply_refused",
        name: "new-run",
        reason: "EvictCooldown",
      },
    });
  });

  // Kills: a parser that splits the why at its first ';' (the unknown-readiness
  // text deliberately contains one), and a ModelRun-only wiring that misses
  // the same refusal when the ModelHost path throws it.
  test.each([
    [
      "ModelRun EvictMinResidencyUnknown",
      MODEL_RUN_YAML,
      MIN_RESIDENCY_UNKNOWN_MESSAGE,
      "EvictMinResidencyUnknown",
      "new-run",
    ],
    [
      "ModelHost EvictMinResidency",
      MODEL_HOST_YAML,
      MIN_RESIDENCY_MESSAGE,
      "EvictMinResidency",
      "new-host",
    ],
  ])(
    "R3 the registered tool maps a thrown %s refusal",
    async (_label, yaml, message, reason, name) => {
      stubWorkloadApplyRejects(message);

      const result = await callWetApply(yaml);

      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(parseToolJson(result)).toEqual({
        ok: false,
        code: "apply_refused",
        error: `workloadApply refused by the residency policy (${reason}): ${message}`,
      });

      const lines = auditLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        tool: "llamactl.workload.apply",
        dryRun: false,
        input: { dryRun: false, bytes: yaml.length },
        result: {
          ok: false,
          code: "apply_refused",
          name,
          reason,
        },
      });
    },
  );

  // Kills: an over-broad substring match that relabels stop-fence refusals,
  // ownership lookalikes, budget failures, or non-Error throws as residency
  // policy refusals.
  test("R4 non-policy thrown refusals return null", () => {
    const workloadApplyThrownResidencyRefusal = thrownResidencyRefusalAdapter();
    const sessionActiveMessage =
      "refusing to evict 'old-run': sessions s1 are still active; no eviction, stop, or start was attempted";
    const ownershipLookalikeMessage =
      "refusing to evict 'old-run': it is owned by node 'minResidencySeconds of 5', which is not " +
      "verifiably the incoming manifest's node 'gpu1'; no eviction, stop, or start was attempted";
    const budgetExceededMessage =
      "BudgetExceeded: committed 16 GiB plus incoming 16 GiB exceeds budget 24 GiB";
    const thrownValues: unknown[] = [
      new Error(sessionActiveMessage),
      new Error(ownershipLookalikeMessage),
      new Error(budgetExceededMessage),
      sessionActiveMessage,
      undefined,
      { message: COOLDOWN_MESSAGE },
      null,
    ];

    for (const thrown of thrownValues) {
      expect(workloadApplyThrownResidencyRefusal(thrown)).toBeNull();
    }
  });

  // Kills: wiring the catch without documenting that the registered tool
  // throws these envelopes for both workload kinds.
  test("R5 the tool description documents thrown residency refusals for both kinds", () => {
    const src = readFileSync(resolve(import.meta.dir, "../src/tools/mutations.ts"), "utf8");
    const body = functionBody(src, "function registerWorkloadApply(server: McpServer): void {");

    expect(body).not.toBe("");
    const description = /description:\s*"([^"\n]+)"/.exec(body)?.[1] ?? "";
    expect(description).toContain("throws these refusals");
    expect(description).toContain("ModelRun and ModelHost alike");
  });
});

describe("#519 MCP workload.apply thrown residency policy guards", () => {
  test.each([
    [
      "BudgetExceeded",
      "BudgetExceeded: committed 16 GiB plus incoming 16 GiB exceeds budget 24 GiB",
    ],
    [
      "EvictSessionActive",
      "refusing to evict 'old-run': sessions s1 are still active; no eviction, stop, or start was attempted",
    ],
  ])(
    "G1 guard: a thrown %s refusal keeps today's raw failure and writes no audit line",
    async (_label, message) => {
      stubWorkloadApplyRejects(message);

      const result = await callWetApply(MODEL_RUN_YAML);

      expect(auditLines()).toEqual([]);
      if (isThrownResult(result)) return;
      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(textOf(result)).toContain(message);
      expect(parseToolJson(result)?.["code"]).not.toBe("apply_refused");
    },
  );

  test("G2 guard: a resolved pending EvictCooldown payload still maps to apply_refused", async () => {
    stubWorkloadApplyResolves(pendingRefusalPayload("EvictCooldown", COOLDOWN_MESSAGE));

    const result = await callWetApply(MODEL_RUN_YAML);

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(parseToolJson(result)).toMatchObject({ ok: false, code: "apply_refused" });
    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.["result"]).toMatchObject({ reason: "EvictCooldown" });
  });

  test("G3 guard: remote apply keeps the pinned residency refusal text", () => {
    const src = readFileSync(
      resolve(import.meta.dir, "../../remote/src/workload/apply.ts"),
      "utf8",
    );
    // The cooldown sentence is split across a template concatenation in
    // apply.ts; flatten that source spelling so the pin checks the emitted text.
    const flattened = src.replaceAll(/` \+\n\s+`/g, "");

    for (const needle of [
      "no eviction, stop, or start was attempted",
      "under the node's minResidencySeconds of ",
      "its residency readiness could not be verified (",
      "under the node's switchCooldownSeconds of ",
      "its node's last profile switch could not be verified (",
      "refusing to evict '",
    ]) {
      const haystack = needle === "under the node's switchCooldownSeconds of " ? flattened : src;
      expect(haystack).toContain(needle);
    }
  });
});
