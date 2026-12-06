// Part of #519: the residency policy eviction refusals (EvictMinResidency,
// EvictMinResidencyUnknown, EvictCooldown, EvictCooldownUnknown) must reach
// the model as an isError apply_refused envelope, not as a plain
// unchanged/pending payload, while the stop-fence reasons keep their own
// mapping. RED slice: every R case fails by assertion on the base.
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
let workloadApplyCalls = 0;

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-apply-residency-"));
  auditDir = join(runtimeDir, "audit");
  workloadApplyCalls = 0;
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

interface TextResponse {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  [key: string]: unknown;
}

type WorkloadApplyToolResultFn = (payload: unknown) => {
  response: TextResponse;
  audit: Record<string, unknown>;
};

const fn = (mutations as Record<string, unknown>)["workloadApplyToolResult"];
const transition = "2026-01-02T03:04:05.000Z";

function adapter(): WorkloadApplyToolResultFn {
  expect(typeof fn).toBe("function");
  return fn as WorkloadApplyToolResultFn;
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

// Matches what evictRefusalResult writes when the target already exists
// (action "unchanged"): the refusal rides on a second, False EvictRefused
// condition next to the True Applied condition.
function matchesRefusalPayload(reason: string, message: string): Record<string, unknown> {
  return applyPayload({
    action: "unchanged",
    phase: "Running",
    serverPid: 123,
    endpoint: "http://127.0.0.1:8081",
    conditions: [
      {
        type: "Applied",
        status: "True",
        reason: "unchanged",
        lastTransitionTime: transition,
      },
      {
        type: "EvictRefused",
        status: "False",
        reason,
        message,
        lastTransitionTime: transition,
      },
    ],
  });
}

function responseText(response: TextResponse): string {
  return response.content[0]?.text ?? "";
}

function functionBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start === -1) return "";
  const rest = src.slice(start);
  const end = rest.indexOf("\n}\n");
  return end === -1 ? rest : rest.slice(0, end + 3);
}

// The registered tool builds its caller via router.createCaller({}) at call
// time, so stubbing createCaller swaps in a canned workloadApply result
// without a real node or manifest store.
function stubWorkloadApply(payload: unknown): void {
  const spy = spyOn(router, "createCaller").mockImplementation(((): {
    workloadApply: () => Promise<unknown>;
  } => ({
    workloadApply: (): Promise<unknown> => {
      workloadApplyCalls += 1;
      return Promise.resolve(payload);
    },
  })) as unknown as typeof router.createCaller);
  restoreCaller = (): void => {
    spy.mockRestore();
  };
}

async function connected(): Promise<{ client: Client; server: McpServer }> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  void server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

async function callWetApplyArgs(args: Record<string, unknown>): Promise<unknown> {
  const { client, server } = await connected();
  try {
    return await client.callTool({
      name: "llamactl.workload.apply",
      arguments: args,
    });
  } finally {
    await server.close();
    await client.close();
  }
}

function callWetApply(): Promise<unknown> {
  return callWetApplyArgs({ yaml: "kind: ModelRun\n", dryRun: false });
}

const MINIMAL_MODEL_RUN_YAML = [
  "apiVersion: llamactl/v1",
  "kind: ModelRun",
  "metadata:",
  "  name: w1",
  "spec:",
  "  node: local",
  "  target:",
  "    kind: rel",
  "    value: GLM-5.3-Flash-a4e3s-j2ipper/5716e483/GLM-5.3-Flash-a4e3s-00001-of-00004.gguf",
  "",
].join("\n");

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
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

const COOLDOWN_MESSAGE =
  "refusing to evict 'v': the node's last profile switch was 12s ago, under the node's switchCooldownSeconds of 300; retry in 288s; no eviction, stop, or start was attempted";

const RESIDENCY_REASONS = [
  "EvictCooldown",
  "EvictCooldownUnknown",
  "EvictMinResidency",
  "EvictMinResidencyUnknown",
] as const;

describe("#519 MCP workload.apply residency policy refusal", () => {
  // Kills: an EvictCooldown refusal on a fresh placement reaching the model
  // as an ordinary pending payload instead of an isError apply_refused.
  test("R1 pending EvictCooldown refusal returns isError apply_refused and audits it", () => {
    const workloadApplyToolResult = adapter();
    const payload = pendingRefusalPayload("EvictCooldown", COOLDOWN_MESSAGE);

    const { response, audit } = workloadApplyToolResult(payload);

    expect(response.isError).toBe(true);
    expect(JSON.parse(responseText(response))).toEqual({
      ...payload,
      ok: false,
      code: "apply_refused",
      error: `workloadApply refused by the residency policy (EvictCooldown): ${COOLDOWN_MESSAGE}`,
    });
    expect(audit).toEqual({
      ok: false,
      code: "apply_refused",
      name: "w1",
      reason: "EvictCooldown",
    });
  });

  // Kills: mapping only the first False condition, so a refusal on the
  // matches shape (second condition, EvictRefused) slips through as a plain
  // unchanged payload.
  test.each(["EvictMinResidency", "EvictMinResidencyUnknown", "EvictCooldownUnknown"])(
    "R2 unchanged %s refusal returns isError apply_refused and audits it",
    (reason) => {
      const workloadApplyToolResult = adapter();
      const payload = matchesRefusalPayload(reason, COOLDOWN_MESSAGE);

      const { response, audit } = workloadApplyToolResult(payload);

      expect(response.isError).toBe(true);
      expect(JSON.parse(responseText(response))).toEqual({
        ...payload,
        ok: false,
        code: "apply_refused",
        error: `workloadApply refused by the residency policy (${reason}): ${COOLDOWN_MESSAGE}`,
      });
      expect(audit).toEqual({
        ok: false,
        code: "apply_refused",
        name: "w1",
        reason,
      });
    },
  );

  // Kills: hard-coding a ': ' message suffix that leaves a dangling colon
  // when the refusal condition carries no message.
  test("R3 pending refusal with no message drops the ': ' suffix", () => {
    const workloadApplyToolResult = adapter();
    const payload = pendingRefusalPayload("EvictMinResidency");

    const { response } = workloadApplyToolResult(payload);

    expect(response.isError).toBe(true);
    const parsed = JSON.parse(responseText(response)) as { error?: unknown };
    expect(parsed).toMatchObject({
      ok: false,
      code: "apply_refused",
      error: "workloadApply refused by the residency policy (EvictMinResidency)",
    });
    expect(parsed.error).toBe("workloadApply refused by the residency policy (EvictMinResidency)");
  });

  // Kills: adding the pure mapping but leaving the registered tool on the raw
  // payload path, or auditing the raw result instead of the refusal.
  test("R4 the registered tool returns isError apply_refused with an ok:false audit row", async () => {
    stubWorkloadApply(pendingRefusalPayload("EvictCooldown", COOLDOWN_MESSAGE));

    const result = await callWetApply();

    expect((result as { isError?: boolean }).isError).toBe(true);
    const payload = JSON.parse(textOf(result)) as { ok?: unknown; code?: unknown };
    expect(payload.code).toBe("apply_refused");
    expect(payload.ok).toBe(false);

    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ tool: "llamactl.workload.apply", dryRun: false });
    expect(lines[0]?.["result"]).toMatchObject({
      ok: false,
      code: "apply_refused",
      reason: "EvictCooldown",
    });
  });

  // Kills: implementing the mapping without documenting it in the tool
  // description, so the model never learns the refusals exist.
  test("R5 the tool description documents the residency policy refusals", () => {
    const src = readFileSync(resolve(import.meta.dir, "../src/tools/mutations.ts"), "utf8");
    const body = functionBody(src, "function registerWorkloadApply(server: McpServer): void {");

    expect(body).not.toBe("");
    const description = /description:\s*"([^"\n]+)"/.exec(body)?.[1] ?? "";
    expect(description).toContain("residency policy");
    expect(description).toContain("apply_refused");
    for (const reason of RESIDENCY_REASONS) {
      expect(description).toContain(reason);
    }
  });

  // Kills: shipping the mapping without the operator-facing documentation
  // paragraph in docs/dynamic-residency.md.
  test("R6 dynamic-residency.md documents the residency policy refusal mapping", () => {
    const doc = readFileSync(
      resolve(import.meta.dir, "../../../docs/dynamic-residency.md"),
      "utf8",
    );
    const needle = "workloadApply refused by the residency policy (<reason>): <message>";
    const paragraph = doc
      .split(/\n\n+/)
      .find((chunk) => chunk.includes("`llamactl.workload.apply`") && chunk.includes(needle));

    expect(paragraph).toBeDefined();
    expect(paragraph).not.toBe("");
    if (paragraph === undefined) return;
    expect(paragraph).toContain("`EvictMinResidency`");
    expect(paragraph).toContain("`EvictMinResidencyUnknown`");
    expect(paragraph).toContain("`EvictCooldown`");
    expect(paragraph).toContain("`EvictCooldownUnknown`");
    expect(paragraph).toContain("`apply_refused`");
    expect(paragraph).toContain("(Part of #519)");
  });

  // Kills: renaming or dropping a refusal reason in the remote apply writer,
  // and (the RED part) wiring the adapter for reasons the source never writes.
  test("R7 every residency refusal reason written by remote apply maps to isError", () => {
    const src = readFileSync(
      resolve(import.meta.dir, "../../remote/src/workload/apply.ts"),
      "utf8",
    );
    const reasons = [
      ...new Set(
        [...src.matchAll(/reason: "(Evict(?:MinResidency|Cooldown)(?:Unknown)?)"/g)]
          .map((m) => m[1])
          .filter((reason): reason is string => reason !== undefined),
      ),
    ].sort();

    expect(reasons).toEqual([
      "EvictCooldown",
      "EvictCooldownUnknown",
      "EvictMinResidency",
      "EvictMinResidencyUnknown",
    ]);

    const workloadApplyToolResult = adapter();
    for (const reason of reasons) {
      const { response } = workloadApplyToolResult(pendingRefusalPayload(reason, COOLDOWN_MESSAGE));
      expect(response.isError).toBe(true);
    }
  });
});

describe("#519 MCP workload.apply residency policy guards", () => {
  // Kills: over-broad matching that would map any eviction-flavoured reason.
  test("G1 guard: an unrelated eviction reason stays a non-error", () => {
    const workloadApplyToolResult = adapter();
    const payload = pendingRefusalPayload("EvictKindUnsupported");

    const { response, audit } = workloadApplyToolResult(payload);

    expect(response.isError).toBeUndefined();
    expect(JSON.parse(responseText(response))).toEqual(payload);
    expect(audit).toEqual({ name: "w1" });
  });

  test("G2 guard: a True residency condition is not mapped", () => {
    const workloadApplyToolResult = adapter();
    const payload = applyPayload({
      action: "pending",
      phase: "Failed",
      serverPid: null,
      endpoint: null,
      conditions: [
        {
          type: "EvictRefused",
          status: "True",
          reason: "EvictCooldown",
          lastTransitionTime: transition,
        },
      ],
    });

    const { response, audit } = workloadApplyToolResult(payload);

    expect(response.isError).toBeUndefined();
    expect(JSON.parse(responseText(response))).toEqual(payload);
    expect(audit).toEqual({ name: "w1" });
  });

  // Kills: the residency mapping winning over a genuine stop-fence refusal in
  // the same payload.
  test("G3 guard: a StopRefused condition keeps the stop-fence mapping", () => {
    const workloadApplyToolResult = adapter();
    const payload = applyPayload({
      action: "unchanged",
      phase: "Running",
      serverPid: 123,
      endpoint: "http://127.0.0.1:8081",
      conditions: [
        {
          type: "Applied",
          status: "False",
          reason: "StopRefused",
          message: "serverStop refused: SessionsActive: s1",
          lastTransitionTime: transition,
        },
        {
          type: "EvictRefused",
          status: "False",
          reason: "EvictCooldown",
          message: COOLDOWN_MESSAGE,
          lastTransitionTime: transition,
        },
      ],
    });

    const { response, audit } = workloadApplyToolResult(payload);

    expect(response.isError).toBe(true);
    const error = String((JSON.parse(responseText(response)) as { error?: unknown }).error);
    expect(error.startsWith("workloadApply refused by the node stop fence (StopRefused)")).toBe(
      true,
    );
    expect(audit["reason"]).toBe("StopRefused");
  });

  test("G4 guard: a dry run never calls workloadApply", async () => {
    stubWorkloadApply(pendingRefusalPayload("EvictCooldown", COOLDOWN_MESSAGE));

    await callWetApplyArgs({ yaml: MINIMAL_MODEL_RUN_YAML, dryRun: true });

    expect(workloadApplyCalls).toBe(0);
  });
});
