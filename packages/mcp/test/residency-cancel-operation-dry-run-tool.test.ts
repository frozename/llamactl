// #284 (DF-11): `llamactl.residency.cancelOperation` dry-run previews — RED
// tests pinning the read-only projection of the process-local cancel.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  CompatibilityCallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  openResidencyOperationStore,
  type ResidencyLifecycleStore,
  type ResidencyOperationStore,
} from "../../remote/src/residency/store.js";
import { saveNodeRun } from "../../remote/src/workload/noderun-store.js";
import { type ModelRun, ModelRunSchema } from "../../remote/src/workload/schema.js";
import { saveWorkload } from "../../remote/src/workload/store.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const TOOL = "llamactl.residency.cancelOperation";

let runtimeDir = "";
let auditDir = "";
let storePath = "";
const originalEnv = { ...process.env };

type StepOutcome = { ok: true } | { ok: false; detail: string };

type ApplyProfileSteps = {
  stop: (workload: string) => Promise<StepOutcome>;
  start: (workload: string) => Promise<StepOutcome>;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

type StoreHandle = ResidencyOperationStore & ResidencyLifecycleStore;

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-runtime-"));
  auditDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-audit-"));
  storePath = join(runtimeDir, "residency-state", "operations.sqlite");
  // Scope llamactl state (preset-overrides.tsv etc.) + audit writes
  // into the sandbox so no test touches the real `~/.llamactl`.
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
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMACTL_NODE_NAME: "local",
  });
  setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  setResidencyLeaseRegistry(null);
});

afterEach(async () => {
  await resetStepsSeam();
  setResidencyLeaseRegistry(null);
  setSystemTime();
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

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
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

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function runManifest(
  name: string,
  options: {
    profiles?: string;
    phase?: "Pending" | "Running" | "Failed" | "Stopped";
    expectedMemoryGiB?: number;
  } = {},
): ModelRun {
  const annotations =
    options.profiles === undefined
      ? undefined
      : { ["llamactl.io/residency-profiles"]: options.profiles };
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...(annotations === undefined ? {} : { annotations }),
    },
    spec: {
      node: "local",
      enabled: true,
      target: { kind: "rel", value: "org/repo/run.gguf" },
      ...(options.expectedMemoryGiB === undefined
        ? {}
        : { resources: { expectedMemoryGiB: options.expectedMemoryGiB } }),
    },
    ...(options.phase === undefined
      ? {}
      : {
          status: {
            phase: options.phase,
            lastTransitionTime: "2026-01-01T00:00:00.000Z",
          },
        }),
  });
}

function seedRouterFixture(): void {
  const workloadsDir = join(runtimeDir, "workloads");
  saveWorkload(
    runManifest("chat-a", { profiles: "chat", phase: "Running", expectedMemoryGiB: 10 }),
    workloadsDir,
  );
  saveWorkload(
    runManifest("code-b", { profiles: "code", phase: "Stopped", expectedMemoryGiB: 12 }),
    workloadsDir,
  );
  saveNodeRun(
    {
      apiVersion: "llamactl/v1",
      kind: "NodeRun",
      metadata: { name: "local", labels: {} },
      spec: { node: "local", budget: { memoryGiB: 24 }, infra: [] },
    },
    workloadsDir,
  );
}

function seedInflight(): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({ ownerId: "other-writer", incarnation: "x" });
    const begun = store.beginOperation({
      fenceToken: fence.fenceToken,
      operationId: "op-inflight",
      model: "profile-switch:local",
      targetState: "profile:chat",
      desiredRevision: 0,
      reservationGiB: 0,
      nowMs: Date.now(),
    });
    expect(begun.ok).toBe(true);
  } finally {
    store.close();
  }
}

function withStore<T>(fn: (store: StoreHandle) => T): T {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function blockingSteps(): { steps: ApplyProfileSteps; release: Deferred<undefined> } {
  const release = deferred<undefined>();
  const gate = (action: "stop" | "start"): Promise<StepOutcome> => {
    if (action !== "stop") return Promise.resolve({ ok: true });
    return release.promise.then((): StepOutcome => ({ ok: true }));
  };
  return {
    steps: {
      stop: () => gate("stop"),
      start: () => gate("start"),
    },
    release,
  };
}

async function applyProfileModule(): Promise<Record<string, unknown>> {
  return await import("../../remote/src/residency/apply-profile.js").catch(() => ({}));
}

async function installSteps(steps: ApplyProfileSteps): Promise<void> {
  const mod = await applyProfileModule();
  const set = mod["__setResidencyApplyProfileStepsForTests"];
  expect(typeof set).toBe("function");
  (set as (steps: ApplyProfileSteps | null) => void)(steps);
}

async function resetStepsSeam(): Promise<void> {
  const mod = await applyProfileModule();
  const reset = mod["__setResidencyApplyProfileStepsForTests"];
  if (typeof reset === "function") {
    (reset as (steps: ApplyProfileSteps | null) => void)(null);
  }
}

describe("llamactl.residency.cancelOperation dry-run preview (#284)", () => {
  test("C1: listTools advertises dryRun", async () => {
    const { client } = await connected();

    const list = await client.listTools();
    const tool = list.tools.find((candidate) => candidate.name === TOOL);

    expect(tool).toBeDefined();
    const schema = (tool?.inputSchema ?? {}) as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toContain("dryRun");
  });

  test("C2: a missing operation previews not-found without confirm or a store write", async () => {
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      operationId: "op-missing",
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    expect(safeJson(textOf(result))).toEqual({
      ok: false,
      dryRun: true,
      outcome: "not-found",
      operationId: "op-missing",
      detail: "no residency operation op-missing in the node-local store",
    });
    expect(existsSync(storePath)).toBe(false);
  });

  test("C3: a foreign nonterminal operation previews not-owned without touching it", async () => {
    seedInflight();
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      operationId: "op-inflight",
      dryRun: true,
    });

    const payload = safeJson(textOf(result));
    expect(result.isError).toBe(true);
    expect(payload?.["outcome"]).toBe("not-owned-by-this-process");
    expect(payload?.["dryRun"]).toBe(true);
    const record = withStore((store) => store.getOperation("op-inflight"));
    expect(record?.phase).toBe("pending");
    expect(record?.outcome).toBeNull();
  });

  test("C4: dryRun wins over confirm", async () => {
    const { client } = await connected();

    const result = await guardedCallTool(client, TOOL, {
      operationId: "op-missing",
      dryRun: true,
      confirm: true,
    });

    const payload = safeJson(textOf(result));
    expect(payload?.["dryRun"]).toBe(true);
    expect(payload?.["outcome"]).toBe("not-found");
  });

  test("C5: the preview is audited as dryRun", async () => {
    const { client } = await connected();

    await guardedCallTool(client, TOOL, { operationId: "op-missing", dryRun: true });

    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.["tool"]).toBe(TOOL);
    expect(lines[0]?.["dryRun"]).toBe(true);
    expect(lines[0]?.["input"]).toEqual({ operationId: "op-missing", dryRun: true });
  });

  test("C6: an owned in-flight switch previews would-request-cancel without aborting it", async () => {
    seedRouterFixture();
    const blocking = blockingSteps();
    await installSteps(blocking.steps);
    const { client } = await connected();

    const applyP = guardedCallTool(client, "llamactl.residency.applyProfile", {
      node: "local",
      to: "code",
      from: "chat",
      dryRun: false,
      confirm: true,
    });
    let operationId = "";
    try {
      for (let i = 0; i < 200 && operationId === ""; i++) {
        const nonterminal = withStore((store) => store.listNonterminal());
        operationId = nonterminal[0]?.operationId ?? "";
        if (operationId === "") await Bun.sleep(5);
      }
      expect(operationId).not.toBe("");

      const cancel = await guardedCallTool(client, TOOL, {
        operationId,
        dryRun: true,
        confirm: true,
      });

      const payload = safeJson(textOf(cancel));
      expect(cancel.isError).not.toBe(true);
      expect(payload?.["ok"]).toBe(true);
      expect(payload?.["dryRun"]).toBe(true);
      expect(payload?.["outcome"]).toBe("would-request-cancel");
    } finally {
      blocking.release.resolve(undefined);
      await applyP;
    }

    const applyPayload = safeJson(textOf(await applyP));
    expect(applyPayload?.["outcome"]).toBe("stops-and-starts-ran");
    expect(applyPayload?.["outcome"]).not.toBe("cancelled");
  });
});
