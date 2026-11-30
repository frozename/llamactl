// #284 (DF-11): `llamactl.residency.releaseSession` dry-run previews — RED
// tests pinning the read-only projection of the per-session release.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  CompatibilityCallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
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

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.releaseSession";

let runtimeDir = "";
let auditDir = "";
let nowMs = 1_000;
let reg: SessionRefcounts;
const originalEnv = { ...process.env };

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-runtime-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-audit-"));
  // Scope llamactl state + audit writes into the sandbox so no test touches
  // the real `~/.llamactl`.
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

async function toolNames(client: Client): Promise<string[]> {
  const list = await client.listTools();
  return list.tools.map((t) => t.name);
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return content[0]?.text ?? "";
}

function parsedText(result: unknown): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

function payloadOf(result: unknown): Record<string, unknown> {
  expect(textOf(result).startsWith("{"), "tool result is a JSON payload").toBe(true);
  return parsedText(result);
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

function auditLines(): Record<string, unknown>[] {
  const files = readdirSync(auditDir).filter((f) => f.startsWith("llamactl-"));
  const out: Record<string, unknown>[] = [];
  for (const f of files) {
    const body = readFileSync(join(auditDir, f), "utf8");
    for (const line of body.trim().split("\n")) {
      if (line) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

type RegistryCounts = {
  releaseSession: number;
  forceRelease: number;
  checkUnload: number;
  acquire: number;
  release: number;
  cancelAcquire: number;
  touch: number;
  snapshot: number;
};

function countingRegistry(inner: SessionRefcounts): {
  registry: SessionRefcounts;
  counts: RegistryCounts;
} {
  const counts: RegistryCounts = {
    releaseSession: 0,
    forceRelease: 0,
    checkUnload: 0,
    acquire: 0,
    release: 0,
    cancelAcquire: 0,
    touch: 0,
    snapshot: 0,
  };
  const registry: SessionRefcounts = {
    acquire: (sessionId, workload) => {
      counts.acquire += 1;
      return inner.acquire(sessionId, workload);
    },
    release: (sessionId, generation) => {
      counts.release += 1;
      inner.release(sessionId, generation);
    },
    cancelAcquire: (sessionId, generation) => {
      counts.cancelAcquire += 1;
      inner.cancelAcquire?.(sessionId, generation);
    },
    touch: (sessionId) => {
      counts.touch += 1;
      inner.touch(sessionId);
    },
    forceRelease: (workload) => {
      counts.forceRelease += 1;
      return inner.forceRelease(workload);
    },
    activeSessions: (workload) => inner.activeSessions(workload),
    checkUnload: (workload, opts) => {
      counts.checkUnload += 1;
      return inner.checkUnload(workload, opts);
    },
    snapshot: () => {
      counts.snapshot += 1;
      const snapshot = inner.snapshot?.();
      if (snapshot === undefined) throw new Error("inner registry does not support snapshot");
      return snapshot;
    },
    releaseSession: (sessionId, opts) => {
      counts.releaseSession += 1;
      if (inner.releaseSession === undefined) {
        throw new Error("inner registry does not support per-session release");
      }
      return inner.releaseSession(sessionId, opts);
    },
  };
  return { registry, counts };
}

function seededRegistry(kind: "idle" | "in-flight" | "unknown"): SessionRefcounts {
  const seeded = createSessionRefcounts({ idleTimeoutMs: 60_000, now: () => nowMs });
  if (kind !== "unknown") seeded.acquire("s-1", "gemma4-run-a");
  if (kind === "idle") seeded.release("s-1");
  return seeded;
}

type RegistryVariant = {
  snapshot: "inner" | "throw" | "missing";
  releaseSession: "inner" | "throw" | "missing";
};

// A registry over `inner` whose snapshot / releaseSession either delegate,
// throw "boom" or are absent, to drive the refusal paths of both calls.
function variantRegistry(inner: SessionRefcounts, variant: RegistryVariant): SessionRefcounts {
  const boom = (): never => {
    throw new Error("boom");
  };
  const innerSnapshot: NonNullable<SessionRefcounts["snapshot"]> = () => {
    const snapshot = inner.snapshot?.();
    if (snapshot === undefined) throw new Error("inner registry does not support snapshot");
    return snapshot;
  };
  const innerReleaseSession: NonNullable<SessionRefcounts["releaseSession"]> = (
    sessionId,
    opts,
  ) => {
    if (inner.releaseSession === undefined) {
      throw new Error("inner registry does not support per-session release");
    }
    return inner.releaseSession(sessionId, opts);
  };
  const snapshot = { inner: innerSnapshot, throw: boom, missing: undefined }[variant.snapshot];
  const releaseSession = { inner: innerReleaseSession, throw: boom, missing: undefined }[
    variant.releaseSession
  ];
  const registry: SessionRefcounts = {
    acquire: (sessionId, workload) => inner.acquire(sessionId, workload),
    release: (sessionId, generation) => {
      inner.release(sessionId, generation);
    },
    touch: (sessionId) => {
      inner.touch(sessionId);
    },
    forceRelease: (workload) => inner.forceRelease(workload),
    activeSessions: (workload) => inner.activeSessions(workload),
    checkUnload: (workload, opts) => inner.checkUnload(workload, opts),
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(releaseSession === undefined ? {} : { releaseSession }),
  };
  return registry;
}

async function previewAndWet(
  client: Client,
  variant: RegistryVariant,
): Promise<{
  preview: GuardedToolResult;
  wet: GuardedToolResult;
  previewInner: SessionRefcounts;
}> {
  const previewInner = seededRegistry("idle");
  setSessionRefcountRegistry(variantRegistry(previewInner, variant));
  const preview = await guardedCallTool(client, TOOL, { sessionId: "s-1", dryRun: true });

  // The wet call goes through the router to releaseResidencySession
  // (packages/remote/src/residency/force-unload.ts), the real release.
  setSessionRefcountRegistry(variantRegistry(seededRegistry("idle"), variant));
  const wet = await guardedCallTool(client, TOOL, { sessionId: "s-1", confirm: true });
  return { preview, wet, previewInner };
}

function withoutDryRunFlag(payload: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...payload };
  delete copy["dryRun"];
  return copy;
}

describe("llamactl.residency.releaseSession dry-run preview (#284)", () => {
  test("P1 idle preview needs no confirm", async () => {
    const { client } = await connected();
    reg.acquire("s-1", "gemma4-run-a");
    reg.release("s-1");

    const result = await guardedCallTool(client, TOOL, { sessionId: "s-1", dryRun: true });

    expect(result.isError).toBeFalsy();
    expect(payloadOf(result)).toEqual({
      ok: true,
      dryRun: true,
      sessionId: "s-1",
      workload: "gemma4-run-a",
      refs: 0,
      forced: false,
      source: "operator",
    });
    expect(reg.activeSessions("gemma4-run-a")).toEqual(["s-1"]);
  });

  test("P2 dryRun wins over confirm", async () => {
    const { client } = await connected();
    reg.acquire("s-1", "gemma4-run-a");
    reg.release("s-1");

    const result = await guardedCallTool(client, TOOL, {
      sessionId: "s-1",
      dryRun: true,
      confirm: true,
    });

    expect(result.isError).toBeFalsy();
    expect(payloadOf(result)["dryRun"]).toBe(true);
    expect(reg.activeSessions("gemma4-run-a")).toEqual(["s-1"]);
  });

  test("P3 in-flight preview without force", async () => {
    const { client } = await connected();
    reg.acquire("s-1", "gemma4-run-a");

    const result = await guardedCallTool(client, TOOL, { sessionId: "s-1", dryRun: true });

    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toEqual({
      ok: false,
      dryRun: true,
      reason: "SessionInFlight",
      sessionId: "s-1",
      workload: "gemma4-run-a",
      refs: 1,
      detail:
        "session s-1 has 1 in-flight request(s) on gemma4-run-a; retry once they settle or pass force",
    });
    expect(reg.activeSessions("gemma4-run-a")).toEqual(["s-1"]);
  });

  test("P4 in-flight preview with force", async () => {
    const { client } = await connected();
    reg.acquire("s-1", "gemma4-run-a");

    const result = await guardedCallTool(client, TOOL, {
      sessionId: "s-1",
      dryRun: true,
      force: true,
    });

    expect(result.isError).toBeFalsy();
    expect(payloadOf(result)).toMatchObject({
      ok: true,
      dryRun: true,
      refs: 1,
      forced: true,
      workload: "gemma4-run-a",
    });
    expect(reg.activeSessions("gemma4-run-a")).toEqual(["s-1"]);

    reg.release("s-1");
    const row = reg.snapshot?.().sessions.find((entry) => entry.sessionId === "s-1");
    expect(row).toBeDefined();
    expect(typeof row?.expiresInMs).toBe("number");
  });

  test("P5 SessionNotFound", async () => {
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, { sessionId: "ghost", dryRun: true });

    expect(result.isError).toBe(true);
    const payload = payloadOf(result);
    expect(payload["reason"]).toBe("SessionNotFound");
    expect(payload["detail"]).toBe("no live session ghost (unknown or idled out)");
  });

  test("P6 Unavailable", async () => {
    const { client } = await connected();
    setSessionRefcountRegistry(null);

    const result = await guardedCallTool(client, TOOL, { sessionId: "s-1", dryRun: true });

    expect(result.isError).toBe(true);
    const payload = payloadOf(result);
    expect(payload["reason"]).toBe("Unavailable");
    expect(payload["detail"]).toBe("no session registry installed; nothing to release");
  });

  test("P7 read-only spy", async () => {
    const inner = createSessionRefcounts({ idleTimeoutMs: 60_000, now: () => nowMs });
    inner.acquire("s-idle", "gemma4-run-a");
    inner.release("s-idle");
    inner.acquire("s-inflight", "gemma4-run-a");
    const counting = countingRegistry(inner);
    setSessionRefcountRegistry(counting.registry);
    const { client } = await connected();

    await guardedCallTool(client, TOOL, { sessionId: "s-idle", dryRun: true });
    await guardedCallTool(client, TOOL, { sessionId: "s-inflight", dryRun: true });
    await guardedCallTool(client, TOOL, {
      sessionId: "s-inflight",
      dryRun: true,
      force: true,
    });

    for (const name of [
      "releaseSession",
      "forceRelease",
      "checkUnload",
      "acquire",
      "release",
      "cancelAcquire",
      "touch",
    ] as const) {
      expect(counting.counts[name], name).toBe(0);
    }
    expect(counting.counts.snapshot).toBeGreaterThan(0);
  });

  test("P8 parity with the real call", async () => {
    const { client } = await connected();
    const scenarios = [
      { name: "idle", kind: "idle", args: { sessionId: "s-1" } },
      { name: "in-flight without force", kind: "in-flight", args: { sessionId: "s-1" } },
      {
        name: "in-flight with force",
        kind: "in-flight",
        args: { sessionId: "s-1", force: true },
      },
      { name: "unknown id", kind: "unknown", args: { sessionId: "ghost" } },
    ] as const;

    for (const scenario of scenarios) {
      setSessionRefcountRegistry(seededRegistry(scenario.kind));
      const preview = await guardedCallTool(client, TOOL, { ...scenario.args, dryRun: true });

      setSessionRefcountRegistry(seededRegistry(scenario.kind));
      const wet = await guardedCallTool(client, TOOL, { ...scenario.args, confirm: true });

      expect(Boolean(preview.isError), scenario.name).toBe(Boolean(wet.isError));
      const previewPayload = payloadOf(preview);
      const withoutDryRun = { ...previewPayload };
      delete withoutDryRun["dryRun"];
      expect(withoutDryRun, scenario.name).toEqual(payloadOf(wet));
    }
  });

  test("P9 audit", async () => {
    const { client } = await connected();
    reg.acquire("s-1", "gemma4-run-a");
    reg.release("s-1");

    const result = await guardedCallTool(client, TOOL, { sessionId: "s-1", dryRun: true });

    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.["tool"]).toBe(TOOL);
    expect(lines[0]?.["dryRun"]).toBe(true);
    expect(lines[0]?.["input"]).toEqual({ sessionId: "s-1", force: false, dryRun: true });
    expect(result.isError).toBeFalsy();
  });

  test("P11 a registry whose snapshot throws refuses SessionsUnknown like the real call", async () => {
    const { client } = await connected();

    const { preview, wet, previewInner } = await previewAndWet(client, {
      snapshot: "throw",
      releaseSession: "throw",
    });

    expect(preview.isError).toBe(true);
    expect(payloadOf(preview)).toEqual({
      ok: false,
      dryRun: true,
      reason: "SessionsUnknown",
      sessionId: "s-1",
      detail: "session registry could not release s-1 (boom)",
    });
    expect(wet.isError).toBe(true);
    expect(withoutDryRunFlag(payloadOf(preview))).toEqual(payloadOf(wet));
    expect(previewInner.activeSessions("gemma4-run-a")).toEqual(["s-1"]);
  });

  test("P12 a registry without releaseSession refuses Unavailable like the real call", async () => {
    const { client } = await connected();

    const { preview, wet, previewInner } = await previewAndWet(client, {
      snapshot: "inner",
      releaseSession: "missing",
    });

    expect(preview.isError).toBe(true);
    expect(payloadOf(preview)).toEqual({
      ok: false,
      dryRun: true,
      reason: "Unavailable",
      sessionId: "s-1",
      detail: "the installed session registry does not support per-session release",
    });
    expect(wet.isError).toBe(true);
    expect(withoutDryRunFlag(payloadOf(preview))).toEqual(payloadOf(wet));
    expect(previewInner.activeSessions("gemma4-run-a")).toEqual(["s-1"]);
  });

  test("P13 a registry with neither refuses Unavailable like the real call", async () => {
    const { client } = await connected();

    const { preview, wet } = await previewAndWet(client, {
      snapshot: "missing",
      releaseSession: "missing",
    });

    expect(preview.isError).toBe(true);
    expect(payloadOf(preview)["reason"]).toBe("Unavailable");
    expect(withoutDryRunFlag(payloadOf(preview))).toEqual(payloadOf(wet));
  });

  test("P14 documented exception: no snapshot refuses the preview while the real call releases", async () => {
    const { client } = await connected();

    const { preview, wet, previewInner } = await previewAndWet(client, {
      snapshot: "missing",
      releaseSession: "inner",
    });

    expect(preview.isError).toBe(true);
    expect(payloadOf(preview)).toEqual({
      ok: false,
      dryRun: true,
      reason: "SessionsUnknown",
      sessionId: "s-1",
      detail: "session registry could not preview s-1 (no snapshot)",
    });
    expect(previewInner.activeSessions("gemma4-run-a")).toEqual(["s-1"]);
    expect(wet.isError).toBeFalsy();
    expect(payloadOf(wet)).toMatchObject({ ok: true, sessionId: "s-1", source: "operator" });
  });

  test("P15 documented exception: a throwing snapshot refuses the preview while the real call releases", async () => {
    const { client } = await connected();

    const { preview, wet, previewInner } = await previewAndWet(client, {
      snapshot: "throw",
      releaseSession: "inner",
    });

    expect(preview.isError).toBe(true);
    expect(payloadOf(preview)).toMatchObject({
      reason: "SessionsUnknown",
      detail: "session registry could not release s-1 (boom)",
    });
    expect(previewInner.activeSessions("gemma4-run-a")).toEqual(["s-1"]);
    expect(wet.isError).toBeFalsy();
    expect(payloadOf(wet)).toMatchObject({ ok: true, sessionId: "s-1" });
  });

  test("P16 a dry run without confirm never reaches releaseSession; confirm is still required wet", async () => {
    const inner = seededRegistry("idle");
    const counting = countingRegistry(inner);
    setSessionRefcountRegistry(counting.registry);
    const { client } = await connected();

    const refused = await guardedCallTool(client, TOOL, { sessionId: "s-1" });

    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("refusing without confirm: true");
    expect(counting.counts.releaseSession).toBe(0);
    expect(inner.activeSessions("gemma4-run-a")).toEqual(["s-1"]);
  });

  test("P10 listing", async () => {
    const { client } = await connected();
    expect(await toolNames(client)).toContain(TOOL);

    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === TOOL);

    expect(tool).toBeDefined();
    expect(tool?.description ?? "").toContain("dryRun");
    const schema = (tool?.inputSchema ?? {}) as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toContain("dryRun");
  });
});
