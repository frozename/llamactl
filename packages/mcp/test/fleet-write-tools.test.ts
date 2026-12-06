import type {
  CallToolResult,
  CompatibilityCallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { ChildProcess, spawn, SpawnOptions } from "node:child_process";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { mkdtempSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { registerFleetTools } from "../src/tools/fleet.js";

// Every test in this file must write its audits into a per-test temp dir:
// without LLAMACTL_FLEET_DIR, appendAudit falls back to ~/.llamactl and each
// run leaks mcp-audit lines into the operator's home (#517).
let fleetDir = "";
let originalFleetDir: string | undefined;

beforeEach(() => {
  originalFleetDir = process.env["LLAMACTL_FLEET_DIR"];
  fleetDir = mkdtempSync(join(tmpdir(), "llamactl-fleet-audit-"));
  process.env["LLAMACTL_FLEET_DIR"] = fleetDir;
});

afterEach(() => {
  if (originalFleetDir === undefined) {
    Reflect.deleteProperty(process.env, "LLAMACTL_FLEET_DIR");
  } else {
    process.env["LLAMACTL_FLEET_DIR"] = originalFleetDir;
  }
  rmSync(fleetDir, { recursive: true, force: true });
});

type SpawnFn = typeof spawn;
type SpawnMockOptions = {
  code: number;
  stdout?: string;
  stderr?: string;
  holdOpenMs?: number;
};

function mockSpawn(opts: SpawnMockOptions, calls: { cmd: string; args: string[] }[] = []): SpawnFn {
  return ((cmd: string, args: string[], _options?: SpawnOptions) => {
    calls.push({ cmd, args });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      kill: () => true,
    }) as unknown as ChildProcess;
    setTimeout(() => {
      if (opts.stdout) stdout.emit("data", Buffer.from(opts.stdout));
      if (opts.stderr) stderr.emit("data", Buffer.from(opts.stderr));
      proc.emit("close", opts.code);
    }, opts.holdOpenMs ?? 0);
    return proc;
  }) as unknown as SpawnFn;
}

async function connected(deps?: {
  spawn?: SpawnFn;
  detectExistingSupervisor?: () => Promise<{ running: boolean; pid?: number }>;
}): Promise<{ client: Client }> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerFleetTools(server, {
    ...deps,
    detectExistingSupervisor:
      deps?.detectExistingSupervisor ??
      ((): Promise<{ running: false }> => Promise.resolve({ running: false })),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client };
}

function textOf(result: unknown): string {
  const c = (result as { content?: { type: string; text: string }[] }).content ?? [];
  return c[0]?.text ?? "";
}

function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | CompatibilityCallToolResult> {
  return client.callTool({ name, arguments: args });
}

// ── llamactl_admit_measure ────────────────────────────────────────────────────

describe("llamactl_admit_measure", () => {
  test("success (code 0) returns ok:true with stdout", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0, stdout: '{"peakMb":1024}' }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_admit_measure", {
      workload: "gemma4",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; stdout: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.stdout).toBe('{"peakMb":1024}');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe("bun");
    expect(calls[0]!.args).toContain("admit");
    expect(calls[0]!.args).toContain("measure");
    expect(calls[0]!.args).toContain("gemma4");
  });

  test("failure (non-zero code) returns ok:false with code", async () => {
    const spawnFn = mockSpawn({ code: 1, stderr: "workload not found" });
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_admit_measure", {
      workload: "missing-wl",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as {
      ok: boolean;
      code: number;
      stderr: string;
      error?: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe(1);
    expect(parsed.error).toBe("workload not found");
  });

  test("node flag is appended to args when provided", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    await call(client, "llamactl_admit_measure", {
      workload: "granite",
      node: "mac-mini",
      confirm: true,
    });
    expect(calls[0]!.args).toContain("--node=mac-mini");
  });

  test("does not allow concurrent in-flight runs for the same workload", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0, stdout: "ok", holdOpenMs: 15 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const first = call(client, "llamactl_admit_measure", { workload: "gemma4", confirm: true });
    const second = Promise.resolve().then(() =>
      call(client, "llamactl_admit_measure", { workload: "gemma4", confirm: true }),
    );
    const [, rawSecond] = await Promise.all([first, second]);
    const parsedSecond = JSON.parse(textOf(rawSecond)) as { ok: boolean; error?: string };
    expect(parsedSecond.ok).toBe(false);
    expect(parsedSecond.error).toMatch(/already running/);
    expect(calls).toHaveLength(1);
  });

  test("writes mcp-audit entry on success with LLAMACTL_FLEET_DIR", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0, stdout: '{"peakMb":1024}' }, calls);
    const { client } = await connected({ spawn: spawnFn });
    const result = await call(client, "llamactl_admit_measure", {
      workload: "granite",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean };
    expect(parsed.ok).toBe(true);

    const raw = readFileSync(`${fleetDir}/audit.jsonl`, "utf8").trim();
    const auditLine = JSON.parse(raw.split("\n").at(-1) ?? "{}") as {
      kind: string;
      tool: string;
      outcome: string;
    };
    expect(auditLine.kind).toBe("mcp-audit");
    expect(auditLine.tool).toBe("llamactl_admit_measure");
    expect(auditLine.outcome).toBe("success");
  });

  // ── security: path traversal (defect 1) ──────────────────────────────────

  test("path traversal in workload name is rejected without spawning", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_admit_measure", {
      workload: "../../../etc/passwd",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/invalid workload/i);
    expect(calls).toHaveLength(0);
  });

  test("absolute path in workload name is rejected without spawning", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_admit_measure", {
      workload: "/etc/passwd",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/invalid workload/i);
    expect(calls).toHaveLength(0);
  });

  test("workload with path separator is rejected without spawning", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_admit_measure", {
      workload: "foo/bar",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/invalid workload/i);
    expect(calls).toHaveLength(0);
  });

  // ── security: confirm gate (defect 2) ────────────────────────────────────

  test("requires confirm:true before dispatching", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_admit_measure", { workload: "gemma4" });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/confirm/i);
    expect(calls).toHaveLength(0);
  });

  // ── security: global concurrency cap (defect 2) ──────────────────────────

  test("global concurrency cap rejects excess admits", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0, holdOpenMs: 40 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const p1 = call(client, "llamactl_admit_measure", { workload: "wl-cap-a", confirm: true });
    const p2 = Promise.resolve().then(() =>
      call(client, "llamactl_admit_measure", { workload: "wl-cap-b", confirm: true }),
    );
    const p3 = Promise.resolve().then(() =>
      Promise.resolve().then(() =>
        call(client, "llamactl_admit_measure", { workload: "wl-cap-c", confirm: true }),
      ),
    );
    const [, , rawThird] = await Promise.all([p1, p2, p3]);
    const parsed = JSON.parse(textOf(rawThird)) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/concurrent/i);
    expect(calls.length).toBeLessThan(3);
  });
});

// ── llamactl_supervisor_execute ───────────────────────────────────────────────

describe("llamactl_supervisor_execute", () => {
  test("proposalId mode passes --execute flag", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0, stdout: "executed" }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_supervisor_execute", {
      proposalId: "prop-42",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(true);

    expect(calls[0]!.args).toContain("supervisor");
    expect(calls[0]!.args).toContain("tick");
    expect(calls[0]!.args).toContain("--execute=prop-42");
    expect(calls[0]!.args).not.toContain("--auto");
  });

  test("proposalId mode requires confirm", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_supervisor_execute", { proposalId: "prop-42" });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/destructive operation requires confirm:true/);
    expect(calls).toHaveLength(0);
  });

  test("auto mode passes --auto flag", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    await call(client, "llamactl_supervisor_execute", { auto: true, confirm: true });
    expect(calls[0]!.args).toContain("--auto");
    expect(calls[0]!.args.some((x) => x.startsWith("--execute="))).toBe(false);
  });

  test("supervisor existing process blocks execution", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({
      spawn: spawnFn,
      detectExistingSupervisor: () => Promise.resolve({ running: true, pid: 99 }),
    });

    const result = await call(client, "llamactl_supervisor_execute", {
      proposalId: "prop-1",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/blocked by running supervisor/);
    expect(calls).toHaveLength(0);
  });

  test("severityThreshold is propagated in auto mode", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    await call(client, "llamactl_supervisor_execute", {
      auto: true,
      confirm: true,
      severityThreshold: 2,
    });
    expect(calls[0]!.args).toContain("--severity-threshold=2");
  });

  test("node flag is appended when provided", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    await call(client, "llamactl_supervisor_execute", {
      auto: true,
      confirm: true,
      node: "mac-mini",
    });
    expect(calls[0]!.args).toContain("--node=mac-mini");
  });

  test("neither proposalId nor auto returns validation error without spawning", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_supervisor_execute", { confirm: true });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/exactly one/);
    expect(calls).toHaveLength(0);
  });

  test("both proposalId and auto returns validation error without spawning", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_supervisor_execute", {
      proposalId: "prop-1",
      auto: true,
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/exactly one/);
    expect(calls).toHaveLength(0);
  });

  test("non-zero exit returns ok:false", async () => {
    const spawnFn = mockSpawn({ code: 2, stderr: "proposal not found" });
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_supervisor_execute", {
      proposalId: "bad-id",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; code: number; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe(2);
    expect(parsed.error).toBe("proposal not found");
  });

  // ── security: empty proposalId no-op-as-success (defect 3) ───────────────

  test("empty proposalId is rejected with an error not no-op success", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const result = await call(client, "llamactl_supervisor_execute", {
      proposalId: "",
      confirm: true,
    });
    const parsed = JSON.parse(textOf(result)) as { ok: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/proposalId|invalid|empty/i);
    expect(calls).toHaveLength(0);
  });

  test("does not allow concurrent in-flight runs for the same proposalId", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0, stdout: "executed", holdOpenMs: 15 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const first = call(client, "llamactl_supervisor_execute", {
      proposalId: "prop-42",
      confirm: true,
    });
    const second = Promise.resolve().then(() =>
      call(client, "llamactl_supervisor_execute", { proposalId: "prop-42", confirm: true }),
    );
    const [, rawSecond] = await Promise.all([first, second]);
    const parsedSecond = JSON.parse(textOf(rawSecond)) as { ok: boolean; error?: string };
    expect(parsedSecond.ok).toBe(false);
    expect(parsedSecond.error).toMatch(/already running/);
    expect(calls).toHaveLength(1);
  });

  test("allows a new run after the previous one completes", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0, stdout: "executed" }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const first = await call(client, "llamactl_supervisor_execute", {
      proposalId: "prop-42",
      confirm: true,
    });
    const parsedFirst = JSON.parse(textOf(first)) as { ok: boolean };
    expect(parsedFirst.ok).toBe(true);

    const second = await call(client, "llamactl_supervisor_execute", {
      proposalId: "prop-42",
      confirm: true,
    });
    const parsedSecond = JSON.parse(textOf(second)) as { ok: boolean };
    expect(parsedSecond.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("different proposalIds run concurrently without blocking each other", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnFn = mockSpawn({ code: 0, stdout: "executed", holdOpenMs: 15 }, calls);
    const { client } = await connected({ spawn: spawnFn });

    const first = call(client, "llamactl_supervisor_execute", {
      proposalId: "prop-a",
      confirm: true,
    });
    const second = Promise.resolve().then(() =>
      call(client, "llamactl_supervisor_execute", { proposalId: "prop-b", confirm: true }),
    );
    const [rawFirst, rawSecond] = await Promise.all([first, second]);
    const parsedFirst = JSON.parse(textOf(rawFirst)) as { ok: boolean };
    const parsedSecond = JSON.parse(textOf(rawSecond)) as { ok: boolean };
    expect(parsedFirst.ok).toBe(true);
    expect(parsedSecond.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });
});
