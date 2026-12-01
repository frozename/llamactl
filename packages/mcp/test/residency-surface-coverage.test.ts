// #284 (DF-11): the residency surface coverage pin. Every `residency*`
// procedure on the remote router must be reachable by an operator through BOTH
// the CLI and the MCP surface. The procedures are discovered from
// `router._def.procedures`, so a new residency procedure that ships only as a
// router procedure (no CLI verb, no MCP projection) fails here instead of
// drifting silently into the wire surface.
//
// Both checks look at what is live, not at source text:
// - CLI: each residency verb is driven through `runResidency` with a recording
//   node client, and every procedure must be called by some verb. Each verb is
//   then run as `llamactl residency <verb> --help` through the real `bin.ts`
//   entry, which must recognise it, so dropping the `residency` dispatch case
//   or a subcommand branch fails here.
// - MCP: the server is built and its advertised `listTools()` must carry the
//   procedure's mapped tool (`llamactl.residency.<rest>`), or, for a `*Preview`
//   procedure, the base procedure's tool with a `dryRun` input. The tool
//   source, with comments stripped, must also call the procedure.
//
// Ops Chat is deliberately out of scope: its read/mutation tiers withhold
// `llamactl.residency.forceUnload` and `llamactl.residency.releaseSession` on
// purpose (destructive operator overrides stay CLI/MCP-only, see
// `packages/remote/src/ops-chat/dispatch.ts`), so scanning that surface would
// report an intentional withholding as a gap.
//
// Today `residencyForceUnloadPreview` has no direct MCP call: it is covered
// through `llamactl.residency.forceUnload`'s `dryRun` input, which previews the
// same target without revoking, releasing or stopping anything. The
// `*Preview`/`dryRun` rule above exists to keep that projection honest — the
// base tool must keep advertising the field.
import type { NodeClient } from "@llamactl/remote";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runResidency } from "../../cli/src/commands/residency.js";
import { router } from "../../remote/src/router.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const CLI_BIN = join(import.meta.dir, "..", "..", "cli", "src", "bin.ts");
const MCP_SRC = join(import.meta.dir, "..", "src");
const PREVIEW_SUFFIX = "Preview";
const CLI_SPAWN_TIMEOUT_MS = 15_000;
// Each verb cold-starts the CLI; they run in parallel but the test limit must
// sit above the per-spawn limit.
const CLI_SPAWN_TEST_TIMEOUT_MS = 30_000;

// The residency router surface as of #284. A missing entry means the
// procedure was renamed or dropped, which silently vacuates the two coverage
// tests below, so it is pinned on its own.
const BASELINE_RESIDENCY_PROCEDURES = [
  "residencyApplyProfile",
  "residencyCancelOperation",
  "residencyCancelOperationPreview",
  "residencyEvictIdle",
  "residencyForceUnload",
  "residencyForceUnloadPreview",
  "residencyPlan",
  "residencyProfiles",
  "residencyReleaseSession",
  "residencyStatus",
];

// One operator invocation per residency verb shape. A new residency
// procedure needs a CLI verb and a row here; until both exist the CLI
// coverage test names it as a gap.
const CLI_INVOCATIONS: readonly (readonly string[])[] = [
  ["status", "--node", "gpu1"],
  ["plan", "--node", "gpu1", "--to", "code"],
  ["profiles", "--node", "gpu1"],
  ["apply-profile", "--node", "gpu1", "--to", "code"],
  ["cancel-operation", "op-1", "--yes", "--node", "gpu1"],
  ["cancel-operation", "op-1", "--dry-run", "--node", "gpu1"],
  ["force-unload", "wl-1", "--reason", "coverage", "--yes", "--node", "gpu1"],
  ["force-unload", "wl-1", "--reason", "coverage", "--dry-run", "--node", "gpu1"],
  ["evict-idle", "--node", "gpu1"],
  ["release-session", "sess-1", "--yes", "--node", "gpu1"],
];

const SANDBOX_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_CONFIG",
  "LLAMACTL_MCP_AUDIT_DIR",
  "LLAMACTL_MCP_PIPELINES_DIR",
  "LLAMACTL_WORKLOADS_DIR",
] as const;

let runtimeDir = "";
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), "llamactl-mcp-surface-"));
  // `buildMcpServer()` reads its pipeline/audit/config roots off the env, so
  // the discovery run is scoped to a sandbox and never touches `~/.llamactl`.
  for (const key of SANDBOX_KEYS) {
    savedEnv.set(key, process.env[key]);
    process.env[key] = join(runtimeDir, key.toLowerCase());
  }
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(runtimeDir, { recursive: true, force: true });
});

function residencyProcedures(): string[] {
  const procs = (router as unknown as { _def: { procedures: Record<string, unknown> } })._def
    .procedures;
  return Object.keys(procs)
    .filter((name) => name.startsWith("residency"))
    .sort();
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

// Source text with comments (and types) stripped, so a call-site string that
// only appears in a comment never counts.
function codeOnly(source: string): string {
  return transpiler.transformSync(source);
}

function sourceTree(dir: string, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      for (const [key, value] of sourceTree(path, rel)) out.set(key, value);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.set(rel, codeOnly(readFileSync(path, "utf8")));
    }
  }
  return out;
}

function covers(sources: Map<string, string>, needles: string[]): boolean {
  for (const text of sources.values()) {
    for (const needle of needles) if (text.includes(needle)) return true;
  }
  return false;
}

function baseProcedure(procedure: string): string | undefined {
  return procedure.endsWith(PREVIEW_SUFFIX)
    ? procedure.slice(0, -PREVIEW_SUFFIX.length)
    : undefined;
}

function toolNameOf(procedure: string): string {
  const rest = procedure.slice("residency".length);
  return `llamactl.residency.${rest.slice(0, 1).toLowerCase()}${rest.slice(1)}`;
}

// `tool name -> whether the advertised input schema carries a dryRun field`,
// for every tool the built server advertises through listTools().
async function advertisedTools(): Promise<Map<string, boolean>> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "residency-surface-coverage", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const list = await client.listTools();
    const out = new Map<string, boolean>();
    for (const tool of list.tools) {
      const properties =
        (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      out.set(tool.name, properties["dryRun"] !== undefined);
    }
    return out;
  } finally {
    await client.close();
  }
}

class RecordedCall extends Error {}

// A node client whose every `<proc>.query/mutate/subscribe` records the
// procedure and then throws, so each verb stops right after its first call.
function recordingClient(called: Set<string>): NodeClient {
  const procedure = (name: string): unknown =>
    new Proxy(
      {},
      {
        get: (_target, method): (() => never) | undefined => {
          if (method !== "query" && method !== "mutate" && method !== "subscribe") {
            return undefined;
          }
          return (): never => {
            called.add(name);
            throw new RecordedCall(name);
          };
        },
      },
    );
  return new Proxy(
    {},
    { get: (_target, name) => (typeof name === "string" ? procedure(name) : undefined) },
  ) as NodeClient;
}

// Procedures the CLI residency verbs actually call when driven.
async function cliCalledProcedures(): Promise<Set<string>> {
  const called = new Set<string>();
  const client = recordingClient(called);
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const silent = (() => true) as typeof process.stdout.write;
  process.stdout.write = silent;
  process.stderr.write = silent;
  try {
    for (const args of CLI_INVOCATIONS) {
      try {
        await runResidency([...args], {
          getNodeClientByName: () => client,
          workloadsDir: join(runtimeDir, "cli-workloads"),
        });
      } catch (err) {
        if (!(err instanceof RecordedCall)) throw err;
      }
    }
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
  return called;
}

async function runCliHelp(verb: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI_BIN, "residency", verb, "--help"], {
    env: { ...process.env, HOME: runtimeDir },
    stdout: "pipe",
    stderr: "pipe",
    timeout: CLI_SPAWN_TIMEOUT_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("DF-11 residency surface coverage", () => {
  test("the residency router surface is discovered", () => {
    const found = residencyProcedures();
    expect(found.length).toBeGreaterThan(0);
    for (const name of BASELINE_RESIDENCY_PROCEDURES) expect(found).toContain(name);
  });

  test("every residency procedure is called by a CLI residency verb", async () => {
    const called = await cliCalledProcedures();
    const gaps: string[] = [];
    for (const proc of residencyProcedures()) {
      if (called.has(proc)) continue;
      gaps.push(
        `${proc}: no \`llamactl residency\` verb calls it (driven: ${CLI_INVOCATIONS.map((a) => a.join(" ")).join(" | ")})`,
      );
    }
    expect(gaps).toEqual([]);
  });

  test(
    "every driven residency verb is recognised by the CLI entry",
    async () => {
      const verbs = [...new Set(CLI_INVOCATIONS.map((args) => args[0] ?? ""))];
      const results = await Promise.all(
        verbs.map(async (verb) => [verb, await runCliHelp(verb)] as const),
      );
      const gaps: string[] = [];
      for (const [verb, r] of results) {
        if (r.code === 0 && r.stdout.trim() !== "" && !r.stderr.includes("Unknown")) continue;
        gaps.push(
          `llamactl residency ${verb} --help: exit ${String(r.code)}, stderr: ${r.stderr.trim().slice(0, 200)}`,
        );
      }
      expect(gaps).toEqual([]);
    },
    CLI_SPAWN_TEST_TIMEOUT_MS,
  );

  test("every residency procedure has an advertised MCP projection", async () => {
    const sources = sourceTree(MCP_SRC);
    const tools = await advertisedTools();
    const gaps: string[] = [];
    for (const proc of residencyProcedures()) {
      const base = baseProcedure(proc);
      if (base === undefined) {
        const tool = toolNameOf(proc);
        if (!tools.has(tool)) {
          gaps.push(`${proc}: listTools() advertises no ${tool}`);
        } else if (!covers(sources, [`caller.${proc}(`, `client.${proc}(`])) {
          gaps.push(
            `${proc}: ${tool} is advertised but no caller.${proc}( call in packages/mcp/src`,
          );
        }
        continue;
      }
      const tool = toolNameOf(base);
      if (tools.get(tool) === true) continue;
      gaps.push(
        tools.has(tool)
          ? `${proc}: the base tool ${tool} advertises no dryRun input`
          : `${proc}: listTools() advertises no ${tool} (the base tool for its dryRun projection)`,
      );
    }
    expect(gaps).toEqual([]);
  });

  // The one residency *Preview procedure with no direct MCP call: its projection
  // is the base tool's dryRun input, so that field is part of the DF-11 surface.
  test("residencyForceUnloadPreview stays covered by forceUnload dryRun", async () => {
    const tools = await advertisedTools();
    expect(tools.get("llamactl.residency.forceUnload")).toBe(true);
  });
});
