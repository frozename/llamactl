// #284 (DF-11): the residency surface coverage pin. Every `residency*`
// procedure on the remote router must be reachable by an operator through BOTH
// an operator surface and the MCP surface: a CLI call site anywhere under
// `packages/cli/src` and an MCP projection — a `caller.<proc>(`/`client.<proc>(`
// call under `packages/mcp/src`, or, for a `*Preview` procedure, a `dryRun`
// input on the base procedure's MCP tool. The procedures are discovered from
// `router._def.procedures`, so a new residency procedure that ships only as a
// router procedure (no CLI verb, no MCP projection) fails here instead of
// drifting silently into the wire surface.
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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../../remote/src/router.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";
import { buildMcpServer } from "../src/server.js";

const CLI_SRC = join(import.meta.dir, "..", "..", "cli", "src");
const MCP_SRC = join(import.meta.dir, "..", "src");
const PREVIEW_SUFFIX = "Preview";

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

function sourceTree(dir: string, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      for (const [key, value] of sourceTree(path, rel)) out.set(key, value);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.set(rel, readFileSync(path, "utf8"));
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

// `tool name -> whether the advertised input schema carries a dryRun field`.
async function advertisedDryRun(): Promise<Map<string, boolean>> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "residency-surface-coverage", version: "0.0.0" });
  await client.connect(clientTransport);
  const list = await client.listTools();
  const out = new Map<string, boolean>();
  for (const tool of list.tools) {
    const properties =
      (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    out.set(tool.name, properties["dryRun"] !== undefined);
  }
  return out;
}

describe("DF-11 residency surface coverage", () => {
  test("the residency router surface is discovered", () => {
    const found = residencyProcedures();
    expect(found.length).toBeGreaterThan(0);
    for (const name of BASELINE_RESIDENCY_PROCEDURES) expect(found).toContain(name);
  });

  test("every residency procedure has a CLI call site", () => {
    const sources = sourceTree(CLI_SRC);
    const gaps: string[] = [];
    for (const proc of residencyProcedures()) {
      if (covers(sources, [`.${proc}.query(`, `.${proc}.mutate(`, `.${proc}.subscribe(`])) {
        continue;
      }
      gaps.push(
        `${proc}: no CLI call site under packages/cli/src (no client.${proc}.query(/.mutate(/.subscribe( call)`,
      );
    }
    expect(gaps).toEqual([]);
  });

  test("every residency procedure has an MCP projection", async () => {
    const sources = sourceTree(MCP_SRC);
    const dryRuns = await advertisedDryRun();
    const gaps: string[] = [];
    for (const proc of residencyProcedures()) {
      if (covers(sources, [`caller.${proc}(`, `client.${proc}(`])) continue;
      const base = baseProcedure(proc);
      const tool = base === undefined ? undefined : toolNameOf(base);
      if (tool !== undefined && dryRuns.get(tool) === true) continue;
      gaps.push(
        tool === undefined
          ? `${proc}: no MCP projection under packages/mcp/src (no caller.${proc}(/client.${proc}( call)`
          : `${proc}: no MCP projection under packages/mcp/src (no caller.${proc}(/client.${proc}( call, and the base tool ${tool} advertises no dryRun input)`,
      );
    }
    expect(gaps).toEqual([]);
  });

  // The one residency *Preview procedure with no direct MCP call: its projection
  // is the base tool's dryRun input, so that field is part of the DF-11 surface.
  test("residencyForceUnloadPreview stays covered by forceUnload dryRun", async () => {
    const dryRuns = await advertisedDryRun();
    expect(dryRuns.get("llamactl.residency.forceUnload")).toBe(true);
  });
});
