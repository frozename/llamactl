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
// `residencyForceUnloadPreview` is covered through
// `llamactl.residency.forceUnload`'s `dryRun` input, which sends the read-only
// preview query and never revokes, releases or stops anything. The
// `*Preview`/`dryRun` rule above exists to keep that projection honest — the
// base tool must keep advertising the field and the MCP source must call the
// preview procedure.
//
// Some procedures surface under a different shape, each pinned in a table
// below rather than skipped: a different MCP tool name or a flag on another
// tool (MCP_PROJECTIONS), or a CLI verb outside `llamactl residency`
// (CLI_ELSEWHERE). Procedures with no operator surface by design are listed in
// INTERNAL_ONLY with their caller; operator-facing procedures still missing a
// surface go in PENDING_SURFACE, which names a gap to be filed, not a waiver.
import type { NodeClient } from "@llamactl/remote";

import { RESIDENCY_APPLY_PROFILE_TOOL, RESIDENCY_CALIBRATION_KEY_TOOL } from "@llamactl/remote";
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
const CLI_SRC = join(import.meta.dir, "..", "..", "cli", "src");
const PREVIEW_SUFFIX = "Preview";
const CLI_SPAWN_TIMEOUT_MS = 15_000;
// Each verb cold-starts the CLI; they run in parallel but the test limit must
// sit above the per-spawn limit.
const CLI_SPAWN_TEST_TIMEOUT_MS = 30_000;

// The residency router surface as of #284. A missing entry means the
// procedure was renamed or dropped, which silently vacuates the two coverage
// tests below, so it is pinned on its own.
const BASELINE_RESIDENCY_PROCEDURES = [
  "residencyApplyManagedProfile",
  "residencyApplyManagedProfileReserved",
  "residencyApplyProfile",
  "residencyCalibrationKey",
  "residencyCancelOperation",
  "residencyCancelOperationPreview",
  "residencyEvictIdle",
  "residencyForceUnload",
  "residencyForceUnloadPreview",
  "residencyPlan",
  "residencyProfiles",
  "residencyReleaseSession",
  "residencyReleaseSessionPreview",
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
  ["apply-profile", "--node", "gpu1", "--to", "code", "--managed"],
  ["load", "wl-1", "--node", "gpu1"],
  ["unload", "wl-1", "--node", "gpu1"],
  ["cancel-operation", "op-1", "--yes", "--node", "gpu1"],
  ["cancel-operation", "op-1", "--dry-run", "--node", "gpu1"],
  ["force-unload", "wl-1", "--reason", "coverage", "--yes", "--node", "gpu1"],
  ["force-unload", "wl-1", "--reason", "coverage", "--dry-run", "--node", "gpu1"],
  ["resolve-inference-hold", "wl-1", "--reason", "coverage", "--yes", "--node", "gpu1"],
  ["resolve-inference-hold", "wl-1", "--reason", "coverage", "--dry-run", "--node", "gpu1"],
  ["evict-idle", "--node", "gpu1"],
  ["release-session", "sess-1", "--yes", "--node", "gpu1"],
  ["release-session", "sess-1", "--dry-run", "--node", "gpu1"],
];

// Every residency verb answers `--help` today. This set stays as the place to
// record a verb that does not, as a gap rather than a waiver: the entry test
// still requires `bin.ts` to route it (no "Unknown residency subcommand"),
// and fails once the verb answers --help so the row is removed.
const HELP_PENDING: ReadonlySet<string> = new Set<string>();

// An MCP projection that is not `llamactl.residency.<rest>` of the procedure:
// `tool` is the advertised tool and, when set, `input` is the input field that
// selects this procedure on it.
const MCP_PROJECTIONS: ReadonlyMap<string, { tool: string; input?: string }> = new Map([
  // packages/mcp/src/tools/residency.ts: applyProfile with `managed: true`
  // calls the managed owner's residencyApplyManagedProfile.
  ["residencyApplyManagedProfile", { tool: RESIDENCY_APPLY_PROFILE_TOOL, input: "managed" }],
  // packages/remote/src/residency/managed-operator-control.ts names it in kebab case.
  ["residencyCalibrationKey", { tool: RESIDENCY_CALIBRATION_KEY_TOOL }],
]);

// Operator CLI verbs outside `llamactl residency`. The verb's source file (comments
// stripped) must call the procedure and route the subcommand string.
const CLI_ELSEWHERE: ReadonlyMap<string, { verb: string; file: string; subcommand: string }> =
  new Map([
    [
      "residencyCalibrationKey",
      {
        verb: "llamactl admit calibration-key",
        file: "commands/admit.ts",
        subcommand: "calibration-key",
      },
    ],
  ]);

// Procedures with no operator CLI verb or MCP tool by design. Each must still
// exist on the router and stay unreachable from both surfaces, so the list can
// neither go stale nor hide a surface that has since been added.
const INTERNAL_ONLY: ReadonlyMap<string, string> = new Map([
  [
    "residencyApplyManagedProfileReserved",
    // Callers: none in-tree. packages/remote/src/server/serve.ts
    // (directReservedProfileApply) only serves it as a direct, unbatched POST on
    // an owner whose managedOwnerActivity.enableReservedProfileApply proof is
    // set; docs/managed-profile-demand-gateway.md documents it for the outer
    // demand gateway, and batch/tunnel calls (the NodeClient the CLI/MCP use)
    // have no reservation authority.
    "owner-side bounded idle-switch reservation for a demand gateway (direct POST only, serve.ts)",
  ],
]);

// Operator-facing procedures with no CLI verb and/or MCP tool yet. Each entry
// is a real gap to be filed, not an exemption by design. Empty today.
const PENDING_SURFACE: ReadonlyMap<string, string> = new Map();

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

// Call-site needles for a procedure: a server-side caller (`caller.X(`,
// `createCaller({}).X(`) or a tRPC client (`client.X.query(` / `.mutate(`).
function callNeedles(proc: string): string[] {
  return [`.${proc}(`, `.${proc}.query(`, `.${proc}.mutate(`, `.${proc}.subscribe(`];
}

function exempt(proc: string): boolean {
  return INTERNAL_ONLY.has(proc) || PENDING_SURFACE.has(proc);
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

// `tool name -> the advertised input schema's property names`, for every tool
// the built server advertises through listTools().
async function advertisedTools(): Promise<Map<string, Set<string>>> {
  const server = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "residency-surface-coverage", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const list = await client.listTools();
    const out = new Map<string, Set<string>>();
    for (const tool of list.tools) {
      const properties =
        (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      out.set(tool.name, new Set(Object.keys(properties)));
    }
    return out;
  } finally {
    await client.close();
  }
}

// The MCP coverage gap for one non-exempt procedure, or undefined when covered.
function mcpGap(
  proc: string,
  tools: Map<string, Set<string>>,
  sources: Map<string, string>,
): string | undefined {
  const base = baseProcedure(proc);
  if (base !== undefined) {
    const tool = toolNameOf(base);
    if (tools.get(tool)?.has("dryRun") === true) return undefined;
    return tools.has(tool)
      ? `${proc}: the base tool ${tool} advertises no dryRun input`
      : `${proc}: listTools() advertises no ${tool} (the base tool for its dryRun projection)`;
  }
  const projection = MCP_PROJECTIONS.get(proc);
  const tool = projection?.tool ?? toolNameOf(proc);
  const input = projection?.input;
  const advertised = tools.get(tool);
  if (advertised === undefined) return `${proc}: listTools() advertises no ${tool}`;
  if (input !== undefined && !advertised.has(input)) {
    return `${proc}: ${tool} advertises no ${input} input (its projection)`;
  }
  if (!covers(sources, callNeedles(proc))) {
    return `${proc}: ${tool} is advertised but no call to ${proc} in packages/mcp/src`;
  }
  return undefined;
}

// Every way an exempted procedure is nonetheless reachable from CLI or MCP.
function reachedBy(
  proc: string,
  seen: {
    called: Set<string>;
    tools: Map<string, Set<string>>;
    mcpSources: Map<string, string>;
    cliSources: Map<string, string>;
  },
): string[] {
  const out: string[] = [];
  if (seen.called.has(proc)) out.push(`${proc}: exempted but a residency verb calls it`);
  if (covers(seen.cliSources, callNeedles(proc))) {
    out.push(`${proc}: exempted but packages/cli/src calls it`);
  }
  if (seen.tools.has(toolNameOf(proc))) {
    out.push(`${proc}: exempted but listTools() advertises ${toolNameOf(proc)}`);
  }
  if (covers(seen.mcpSources, callNeedles(proc))) {
    out.push(`${proc}: exempted but packages/mcp/src calls it`);
  }
  return out;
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
    const cliSources = sourceTree(CLI_SRC);
    const gaps: string[] = [];
    for (const proc of residencyProcedures()) {
      if (called.has(proc) || exempt(proc)) continue;
      const elsewhere = CLI_ELSEWHERE.get(proc);
      if (elsewhere !== undefined) {
        const text = cliSources.get(elsewhere.file) ?? "";
        if (
          callNeedles(proc).some((needle) => text.includes(needle)) &&
          text.includes(`"${elsewhere.subcommand}"`)
        ) {
          continue;
        }
        gaps.push(`${proc}: ${elsewhere.verb} (${elsewhere.file}) no longer calls it`);
        continue;
      }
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
        const answered = r.code === 0 && r.stdout.trim() !== "" && !r.stderr.includes("Unknown");
        if (HELP_PENDING.has(verb)) {
          if (answered) {
            gaps.push(`llamactl residency ${verb} --help now answers: drop it from HELP_PENDING`);
          } else if (r.stderr.includes("Unknown") || !r.stderr.includes(`residency ${verb}:`)) {
            gaps.push(
              `llamactl residency ${verb} is not routed by the CLI entry, stderr: ${r.stderr.trim().slice(0, 200)}`,
            );
          }
          continue;
        }
        if (answered) continue;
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
      if (exempt(proc)) continue;
      const gap = mcpGap(proc, tools, sources);
      if (gap !== undefined) gaps.push(gap);
    }
    expect(gaps).toEqual([]);
  });

  // The forceUnload dryRun projection is part of the DF-11 surface only when
  // it delegates to the read-only preview procedure.
  test("residencyForceUnloadPreview stays covered by forceUnload dryRun", async () => {
    const tools = await advertisedTools();
    expect(tools.get("llamactl.residency.forceUnload")?.has("dryRun")).toBe(true);
    expect(covers(sourceTree(MCP_SRC), callNeedles("residencyForceUnloadPreview"))).toBe(true);
  });

  test("every exemption names a live router procedure no surface reaches", async () => {
    const live = new Set(residencyProcedures());
    const called = await cliCalledProcedures();
    const tools = await advertisedTools();
    const mcpSources = sourceTree(MCP_SRC);
    const cliSources = sourceTree(CLI_SRC);
    const problems: string[] = [];
    for (const proc of [...INTERNAL_ONLY.keys(), ...PENDING_SURFACE.keys()]) {
      if (INTERNAL_ONLY.has(proc) && PENDING_SURFACE.has(proc)) {
        problems.push(`${proc}: listed as both INTERNAL_ONLY and PENDING_SURFACE`);
      }
      if (!live.has(proc)) problems.push(`${proc}: exempted but not a router procedure`);
      problems.push(...reachedBy(proc, { called, tools, mcpSources, cliSources }));
    }
    for (const proc of [...MCP_PROJECTIONS.keys(), ...CLI_ELSEWHERE.keys()]) {
      if (!live.has(proc)) problems.push(`${proc}: mapped but not a router procedure`);
      if (exempt(proc)) problems.push(`${proc}: both mapped to a surface and exempted`);
    }
    expect(problems).toEqual([]);
  });
});
