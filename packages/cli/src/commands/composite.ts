import { env as envMod, workloadRuntime } from "@llamactl/core";
import {
  nodeRunKnobScopeWarnings,
  noderunSchema,
  noderunStore,
  workloadSchema,
} from "@llamactl/remote";
import { resolve as resolvePath } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { getNodeClient, isLocalDispatch } from "../dispatcher.js";
import { required } from "../required.js";
import { existsSync, readFileSync } from "../safe-fs.js";

const USAGE = `Usage: llamactl composite <subcommand>

Subcommands:
  apply -f <manifest.yaml> [--dry-run]
      Apply a Composite manifest. With --dry-run, prints the topological
      order + any implied edges (rag→backingService, gateway→upstream)
      without touching runtime state. A workload component whose rel's
      routing stage (catalog stage plus qualification pin/applied
      overrides, #518) is experimental or degraded ends with
      'qualification=<stage>'.
  destroy <name> [--dry-run] [--purge-volumes]
      Tear down a composite in reverse-topological order. --purge-volumes
      also removes any anonymous docker volumes attached to its services
      (docker runtime only — k8s runtimes always cascade via namespace
      delete and honour the PVC lifecycle in that layer). With --dry-run,
      a workload component whose rel's routing stage (catalog stage plus
      qualification pin/applied overrides, #518) is experimental or degraded
      ends with 'qualification=<stage>'.
  list
      List every persisted composite with its phase and component count.
      For each workload whose rel's routing stage (catalog stage plus
      qualification pin/applied overrides, #518) is experimental or
      degraded, a 'qualification: composite/<name> workload/<node> is
      <stage> (...)' note is written to stderr and the stdout table is
      unchanged.
  get <name>
      Print the stored manifest for <name> as YAML. For each workload whose
      rel's routing stage (catalog stage plus qualification pin/applied
      overrides, #518) is experimental or degraded, a
      'qualification: workload/<node> is <stage> (...)' note is written to
      stderr and stdout stays the plain manifest.
  status <name>
      Stream CompositeApplyEvents from the last known / in-flight apply.
`;

export async function runComposite(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "apply":
      return await runApply(rest);
    case "destroy":
      return await runDestroy(rest);
    case "list":
    case "ls":
      return await runList(rest);
    case "get":
      return await runGet(rest);
    case "status":
      return await runStatus(rest);
    case undefined:
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(USAGE);
      return sub === undefined ? 1 : 0;
    default:
      process.stderr.write(`Unknown composite subcommand: ${sub}\n\n${USAGE}`);
      return 1;
  }
}

// ---- apply ---------------------------------------------------------

interface ApplyFlags {
  file: string;
  dryRun: boolean;
}

function parseApplyFlags(args: string[]): ApplyFlags | { error: string } {
  let file = "";
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = required(args[i]);
    if (arg === "-f" || arg === "--file") {
      file = args[++i] ?? "";
    } else if (arg.startsWith("--file=")) {
      file = arg.slice("--file=".length);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "-h" || arg === "--help") {
      return { error: "help" };
    } else if (arg.startsWith("-")) {
      return { error: `Unknown flag: ${arg}` };
    } else {
      return { error: `Unexpected argument: ${arg}` };
    }
  }
  if (!file) return { error: "composite apply: -f <manifest.yaml> is required" };
  return { file, dryRun };
}

/** Shared help/usage handling for parse errors from the flag parsers. */
function reportParseError(error: string): number {
  const stream = error === "help" ? process.stdout : process.stderr;
  stream.write(error === "help" ? USAGE : `${error}\n\n${USAGE}`);
  return error === "help" ? 0 : 1;
}

function flagWorkloadStages(
  workloads: readonly { node: string; target: { kind: string; value: string } }[],
  stages: ReadonlyMap<string, string>,
): Map<string, "experimental" | "degraded"> {
  const stagesByWorkload = new Map<string, "experimental" | "degraded">();
  for (const w of workloads) {
    if (w.target.kind !== "rel") continue;
    const stage = stages.get(w.target.value);
    if (stage !== "experimental" && stage !== "degraded") continue;
    // The composite workload ref name mirrors workloadRefName
    // (packages/remote/src/composite/schema.ts), which returns w.node and is
    // not re-exported from @llamactl/remote.
    stagesByWorkload.set(w.node, stage);
  }
  return stagesByWorkload;
}

function compositeWorkloadStages(
  workloads: readonly { node: string; target: { kind: string; value: string } }[],
): Map<string, "experimental" | "degraded"> {
  const stagesByWorkload = new Map<string, "experimental" | "degraded">();
  if (!workloads.some((w) => w.target.kind === "rel")) return stagesByWorkload;
  const stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
  return flagWorkloadStages(workloads, stages);
}

function workloadStage(
  ref: { kind: string; name: string },
  stages: ReadonlyMap<string, "experimental" | "degraded">,
): "experimental" | "degraded" | undefined {
  return ref.kind === "workload" ? stages.get(ref.name) : undefined;
}

function printApplyDryRun(result: unknown): number {
  const r = result as {
    dryRun: true;
    manifest: {
      metadata: { name: string };
      spec?: {
        workloads?: { node: string; target: { kind: string; value: string } }[];
      };
    };
    order: { kind: string; name: string }[];
    impliedEdges: {
      from: { kind: string; name: string };
      to: { kind: string; name: string };
    }[];
  };
  // Part of #518, consumer signal only: the suffix never changes the
  // request, router result, wet-apply path, or return/exit code.
  const stages = compositeWorkloadStages(r.manifest.spec?.workloads ?? []);
  process.stdout.write(`dry-run composite/${r.manifest.metadata.name}\n`);
  process.stdout.write(`  topological order (${String(r.order.length)} components):\n`);
  if (r.order.length === 0) {
    process.stdout.write(`    (none)\n`);
  } else {
    for (const [i, ref] of r.order.entries()) {
      const qualification = workloadStage(ref, stages);
      const suffix = qualification === undefined ? "" : ` qualification=${qualification}`;
      process.stdout.write(`    ${String(i + 1)}. ${ref.kind}/${ref.name}${suffix}\n`);
    }
  }
  if (r.impliedEdges.length > 0) {
    process.stdout.write(`  implied edges (${String(r.impliedEdges.length)}):\n`);
    for (const edge of r.impliedEdges) {
      process.stdout.write(
        `    ${edge.from.kind}/${edge.from.name} → ${edge.to.kind}/${edge.to.name}\n`,
      );
    }
  }
  return 0;
}

function compositeWorkloadEntries(manifestYaml: string): unknown[] {
  let manifest: unknown;
  try {
    manifest = parseYaml(manifestYaml);
  } catch {
    return [];
  }
  if (typeof manifest !== "object" || manifest === null) return [];
  const spec = (manifest as { spec?: unknown }).spec;
  if (typeof spec !== "object" || spec === null) return [];
  const workloads = (spec as { workloads?: unknown }).workloads;
  return Array.isArray(workloads) ? workloads : [];
}

function compositeWarningNodes(manifestYaml: string): Set<string> {
  const nodes = new Set<string>();
  for (const entry of compositeWorkloadEntries(manifestYaml)) {
    const parsed = workloadSchema.ModelRunSpecSchema.safeParse(entry);
    if (
      parsed.success &&
      parsed.data.enabled &&
      !parsed.data.gateway &&
      parsed.data.node !== "auto"
    ) {
      nodes.add(parsed.data.node);
    }
  }
  return nodes;
}

function compositeNodeRunKnobWarnings(manifestYaml: string): string[] {
  let local = false;
  try {
    local = isLocalDispatch();
  } catch {
    return [];
  }
  if (!local) return [];
  const nodes = compositeWarningNodes(manifestYaml);
  if (nodes.size === 0) return [];
  let nodeRuns: ReturnType<typeof noderunStore.listNodeRuns>;
  try {
    nodeRuns = noderunStore.listNodeRuns();
  } catch {
    return [];
  }
  const scopeWarnings = new Set<string>();
  for (const node of nodes) {
    for (const warning of nodeRunKnobScopeWarnings(node, nodeRuns)) {
      scopeWarnings.add(warning);
    }
  }
  // Each text begins with `NodeRun '<name>'`; `'` sorts below every name character, so this is metadata.name order.
  const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const inertWarnings = new Set<string>();
  for (const run of nodeRuns) {
    if (!nodes.has(run.metadata.name)) continue;
    for (const warning of noderunSchema.nodeRunInertKnobWarnings(run)) {
      inertWarnings.add(warning);
    }
  }
  return [...[...scopeWarnings].sort(byCodeUnit), ...[...inertWarnings].sort(byCodeUnit)];
}

function printApplyResult(result: unknown): number {
  const r = result as {
    dryRun: false;
    ok: boolean;
    status: {
      phase: "Pending" | "Applying" | "Ready" | "Degraded" | "Failed";
      appliedAt?: string;
    };
    rolledBack: boolean;
    componentResults: {
      ref: { kind: string; name: string };
      state: "Ready" | "Failed";
      message?: string;
    }[];
  };
  process.stdout.write(`composite phase: ${r.status.phase}\n`);
  if (r.componentResults.length > 0) {
    process.stdout.write(`components:\n`);
    for (const c of r.componentResults) {
      if (c.state === "Ready") {
        process.stdout.write(`  ✓ ${c.ref.kind}/${c.ref.name}\n`);
      } else {
        process.stdout.write(`  ✗ ${c.ref.kind}/${c.ref.name} — ${c.message ?? "failed"}\n`);
      }
    }
  }
  if (r.rolledBack) {
    process.stdout.write(`rolledBack: true\n`);
  }
  return r.ok ? 0 : 1;
}

async function runApply(args: string[]): Promise<number> {
  const parsed = parseApplyFlags(args);
  if ("error" in parsed) {
    return reportParseError(parsed.error);
  }
  const manifestPath = resolvePath(parsed.file);
  if (!existsSync(manifestPath)) {
    process.stderr.write(`composite apply: file not found: ${manifestPath}\n`);
    return 1;
  }
  const manifestYaml = readFileSync(manifestPath, "utf8");

  // Part of #519: advisory knob-scope and inert-knob warnings only; local
  // dispatch only (remote agents charge their own NodeRun store)
  for (const warning of compositeNodeRunKnobWarnings(manifestYaml)) {
    process.stderr.write(`composite apply: warning: ${warning}\n`);
  }

  const client = getNodeClient();
  let result: unknown;
  try {
    result = await client.compositeApply.mutate({
      manifestYaml,
      dryRun: parsed.dryRun,
    });
  } catch (err) {
    process.stderr.write(`composite apply: ${(err as Error).message}\n`);
    return 1;
  }

  if (parsed.dryRun) {
    return printApplyDryRun(result);
  }
  return printApplyResult(result);
}

// ---- destroy -------------------------------------------------------

interface DestroyFlags {
  name: string;
  dryRun: boolean;
  purgeVolumes: boolean;
}

function parseDestroyFlags(args: string[]): DestroyFlags | { error: string } {
  let name = "";
  let dryRun = false;
  let purgeVolumes = false;
  for (const arg_ of args) {
    const arg = arg_;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--purge-volumes") {
      purgeVolumes = true;
    } else if (arg === "-h" || arg === "--help") {
      return { error: "help" };
    } else if (arg.startsWith("-")) {
      return { error: `Unknown flag: ${arg}` };
    } else if (!name) {
      name = arg;
    } else {
      return { error: `Unexpected argument: ${arg}` };
    }
  }
  if (!name) return { error: "composite destroy: <name> is required" };
  return { name, dryRun, purgeVolumes };
}

function printDestroyDryRun(
  result: unknown,
  stages: ReadonlyMap<string, "experimental" | "degraded">,
): number {
  const r = result as {
    dryRun: true;
    name: string;
    wouldRemove: { kind: string; name: string }[];
  };
  process.stdout.write(`dry-run destroy composite/${r.name}\n`);
  process.stdout.write(`  would remove (reverse-topo, ${String(r.wouldRemove.length)}):\n`);
  if (r.wouldRemove.length === 0) {
    process.stdout.write(`    (none)\n`);
  } else {
    for (const [i, ref] of r.wouldRemove.entries()) {
      const qualification = workloadStage(ref, stages);
      const suffix = qualification === undefined ? "" : ` qualification=${qualification}`;
      process.stdout.write(`    ${String(i + 1)}. ${ref.kind}/${ref.name}${suffix}\n`);
    }
  }
  return 0;
}

async function destroyDryRunStages(
  client: ReturnType<typeof getNodeClient>,
  name: string,
): Promise<Map<string, "experimental" | "degraded">> {
  try {
    // Part of #518: the destroy dry-run result carries no manifest, so
    // re-read it for this consumer-only suffix; the workload ref name is
    // spec.node, mirroring workloadRefName.
    const manifest: unknown = await client.compositeGet.query({ name });
    if (manifest === null || manifest === undefined) return new Map();
    const workloads = (
      manifest as {
        spec?: {
          workloads?: readonly { node: string; target: { kind: string; value: string } }[];
        };
      }
    ).spec?.workloads;
    if (workloads === undefined) return new Map();
    return compositeWorkloadStages(workloads);
  } catch {
    return new Map();
  }
}

export function printDestroyResult(result: unknown, name: string): number {
  const r = result as {
    dryRun: false;
    ok: boolean;
    removed: { kind: string; name: string }[];
    errors: { ref: { kind: string; name: string }; message: string }[];
    manifestPreserved?: boolean;
  };
  if (r.manifestPreserved === true) {
    process.stdout.write(
      `composite/${name} not destroyed: a workload stop was refused; manifest preserved\n`,
    );
  } else {
    process.stdout.write(`destroyed composite/${name}\n`);
  }
  if (r.removed.length > 0) {
    process.stdout.write(`  removed (${String(r.removed.length)}):\n`);
    for (const ref of r.removed) {
      process.stdout.write(`    ✓ ${ref.kind}/${ref.name}\n`);
    }
  }
  if (r.errors.length > 0) {
    process.stdout.write(`  errors (${String(r.errors.length)}):\n`);
    for (const e of r.errors) {
      process.stdout.write(`    ✗ ${e.ref.kind}/${e.ref.name} — ${e.message}\n`);
    }
  }
  return r.ok && r.errors.length === 0 ? 0 : 1;
}

async function runDestroy(args: string[]): Promise<number> {
  const parsed = parseDestroyFlags(args);
  if ("error" in parsed) {
    return reportParseError(parsed.error);
  }

  const client = getNodeClient();
  let result: unknown;
  try {
    result = await client.compositeDestroy.mutate({
      name: parsed.name,
      dryRun: parsed.dryRun,
      purgeVolumes: parsed.purgeVolumes,
    });
  } catch (err) {
    process.stderr.write(`composite destroy: ${(err as Error).message}\n`);
    return 1;
  }

  if (parsed.dryRun) {
    const stages = await destroyDryRunStages(client, parsed.name);
    return printDestroyDryRun(result, stages);
  }
  return printDestroyResult(result, parsed.name);
}

// ---- list ----------------------------------------------------------

interface CompositeListRow {
  metadata: { name: string };
  spec: {
    services: unknown[];
    workloads: unknown[];
    ragNodes: unknown[];
    gateways: unknown[];
  };
  status?: {
    phase: "Pending" | "Applying" | "Ready" | "Degraded" | "Failed";
    appliedAt?: string;
  };
}

async function runList(args: string[]): Promise<number> {
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE);
      return 0;
    }
    process.stderr.write(`composite list: unknown argument ${arg}\n`);
    return 1;
  }

  const client = getNodeClient();
  let rows: CompositeListRow[];
  try {
    rows = await client.compositeList.query();
  } catch (err) {
    process.stderr.write(`composite list: ${(err as Error).message}\n`);
    return 1;
  }

  if (rows.length === 0) {
    process.stdout.write("No composites registered.\n");
    return 0;
  }

  const entries = rows.map((r) => ({
    name: r.metadata.name,
    phase: r.status?.phase ?? "Pending",
    components: String(
      r.spec.services.length +
        r.spec.workloads.length +
        r.spec.ragNodes.length +
        r.spec.gateways.length,
    ),
    applied: r.status?.appliedAt ?? "-",
  }));
  const pad = (s: string, w: number): string => (s.length >= w ? s : s + " ".repeat(w - s.length));
  const nameW = Math.max(4, ...entries.map((e) => e.name.length));
  const phaseW = Math.max(5, ...entries.map((e) => e.phase.length));
  const compsW = Math.max(10, ...entries.map((e) => e.components.length));
  process.stdout.write(
    `${pad("NAME", nameW)}  ${pad("PHASE", phaseW)}  ${pad("COMPONENTS", compsW)}  APPLIED\n`,
  );
  for (const e of entries) {
    process.stdout.write(
      `${pad(e.name, nameW)}  ${pad(e.phase, phaseW)}  ${pad(e.components, compsW)}  ${e.applied}\n`,
    );
  }
  writeListQualificationNotes(rows);
  return 0;
}

// ---- get -----------------------------------------------------------

function qualificationDetail(stage: "experimental" | "degraded"): string {
  return stage === "experimental"
    ? "served only on an exact model pin"
    : "served but ranked behind healthy routes";
}

type QualifyingWorkload = { node: string; target: { kind: string; value: string } };

/** Narrows an unvalidated manifest workload entry defensively, skipping
 * malformed ones. */
function toQualifyingWorkload(entry: unknown): QualifyingWorkload | null {
  if (typeof entry !== "object" || entry === null) return null;
  const w = entry as { node?: unknown; target?: unknown };
  if (typeof w.node !== "string") return null;
  if (typeof w.target !== "object" || w.target === null) return null;
  const target = w.target as { kind?: unknown; value?: unknown };
  if (typeof target.kind !== "string" || typeof target.value !== "string") return null;
  return { node: w.node, target: { kind: target.kind, value: target.value } };
}

/** Part of #518: consumer-only qualification notes on stderr for composite
 * list, after the stdout table is written; a stage-read failure or a
 * rel-free listing writes nothing. */
function writeListQualificationNotes(rows: CompositeListRow[]): void {
  const workloadsByRow = rows.map((row) =>
    row.spec.workloads.flatMap((entry): QualifyingWorkload[] => {
      const w = toQualifyingWorkload(entry);
      return w === null ? [] : [w];
    }),
  );
  if (!workloadsByRow.some((ws) => ws.some((w) => w.target.kind === "rel"))) return;
  let stages: ReadonlyMap<string, string>;
  try {
    stages = workloadRuntime.catalogQualificationStages(envMod.resolveEnv());
  } catch {
    // A catalog or overrides read failure writes nothing and never changes
    // the exit code or stdout.
    return;
  }
  for (const [i, row] of rows.entries()) {
    for (const [node, stage] of flagWorkloadStages(workloadsByRow[i] ?? [], stages)) {
      process.stderr.write(
        `qualification: composite/${row.metadata.name} workload/${node} is ${stage} (${qualificationDetail(stage)})\n`,
      );
    }
  }
}

/** Part of #518: consumer-only qualification notes on stderr, mirroring MCP
 * composite.get, so stdout stays the plain manifest and still pipes into
 * `composite apply -f`. */
function writeGetQualificationNotes(manifest: unknown): void {
  const workloads = (
    manifest as {
      spec?: { workloads?: readonly { node: string; target: { kind: string; value: string } }[] };
    }
  ).spec?.workloads;
  if (workloads === undefined) return;
  let stages: ReadonlyMap<string, "experimental" | "degraded">;
  try {
    stages = compositeWorkloadStages(workloads);
  } catch {
    // A catalog or overrides read failure writes nothing and never changes
    // the exit code or stdout.
    stages = new Map();
  }
  for (const [node, stage] of stages) {
    process.stderr.write(
      `qualification: workload/${node} is ${stage} (${qualificationDetail(stage)})\n`,
    );
  }
}

async function runGet(args: string[]): Promise<number> {
  let name = "";
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE);
      return 0;
    }
    if (arg.startsWith("-")) {
      process.stderr.write(`composite get: unknown flag ${arg}\n`);
      return 1;
    }
    if (!name) name = arg;
    else {
      process.stderr.write(`composite get: unexpected argument ${arg}\n`);
      return 1;
    }
  }
  if (!name) {
    process.stderr.write("composite get: <name> is required\n");
    return 1;
  }

  const client = getNodeClient();
  let manifest: unknown;
  try {
    manifest = await client.compositeGet.query({ name });
  } catch (err) {
    process.stderr.write(`composite get: ${(err as Error).message}\n`);
    return 1;
  }
  if (manifest === null || manifest === undefined) {
    process.stderr.write(`composite '${name}' not found\n`);
    return 1;
  }
  process.stdout.write(stringifyYaml(manifest));
  writeGetQualificationNotes(manifest);
  return 0;
}

// ---- status --------------------------------------------------------

/** Exported for unit testing — maps one event to a single line of output. */
export function formatStatusEvent(e: unknown): string | null {
  if (typeof e !== "object" || e === null) return null;
  const ev = e as Record<string, unknown>;
  switch (ev["type"]) {
    case "phase":
      return `→ phase: ${String(ev["phase"])}`;
    case "component-start": {
      const ref = ev["ref"] as { kind: string; name: string };
      return `  ▸ ${ref.kind}/${ref.name}: starting`;
    }
    case "component-ready": {
      const ref = ev["ref"] as { kind: string; name: string };
      return `  ✓ ${ref.kind}/${ref.name}: ready`;
    }
    case "component-failed": {
      const ref = ev["ref"] as { kind: string; name: string };
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- Preserve existing CLI/test semantics while clearing strict lint debt.
      return `  ✗ ${ref.kind}/${ref.name}: ${String(ev["message"] ?? "failed")}`;
    }
    case "rollback-start": {
      const refs = ev["refs"] as unknown[];
      return `⇢ rolling back ${String(refs.length)} components`;
    }
    case "rollback-complete":
      return `⇠ rollback done`;
    case "done":
      return `⏺ done (ok=${String(ev["ok"])})`;
    default:
      return null;
  }
}

function parseStatusName(args: string[]): { name: string } | { exit: number } {
  let name = "";
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE);
      return { exit: 0 };
    }
    if (arg.startsWith("-")) {
      process.stderr.write(`composite status: unknown flag ${arg}\n`);
      return { exit: 1 };
    }
    if (!name) name = arg;
    else {
      process.stderr.write(`composite status: unexpected argument ${arg}\n`);
      return { exit: 1 };
    }
  }
  if (!name) {
    process.stderr.write("composite status: <name> is required\n");
    return { exit: 1 };
  }
  return { name };
}

// Local caller path: async iterable.
async function streamStatusLocal(iter: AsyncIterable<unknown>): Promise<number> {
  const aborted = { value: false };
  const abort = (): void => {
    aborted.value = true;
  };
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    for await (const ev of iter) {
      if (aborted.value) break;
      const line = formatStatusEvent(ev);
      if (line !== null) process.stdout.write(`${line}\n`);
    }
  } catch (err) {
    process.stderr.write(`composite status: ${(err as Error).message}\n`);
    return 1;
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
  return 0;
}

// Remote path: handler-based subscription with unsubscribe().
async function streamStatusRemote(
  subscribeFn: (...args: unknown[]) => unknown,
  name: string,
): Promise<number> {
  return await new Promise<number>((resolve) => {
    let settled = false;
    const sub = subscribeFn(
      { name },
      {
        onData: (e: unknown) => {
          const line = formatStatusEvent(e);
          if (line !== null) process.stdout.write(`${line}\n`);
        },
        onError: (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`composite status: ${msg}\n`);
          resolve(1);
        },
        onComplete: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(0);
        },
      },
    ) as { unsubscribe: () => void };
    const abort = (): void => {
      if (settled) return;
      settled = true;
      sub.unsubscribe();
      cleanup();
      resolve(0);
    };
    const cleanup = (): void => {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    };
    process.on("SIGINT", abort);
    process.on("SIGTERM", abort);
  });
}

async function runStatus(args: string[]): Promise<number> {
  const parsed = parseStatusName(args);
  if ("exit" in parsed) return parsed.exit;
  const name = parsed.name;

  const client = getNodeClient();
  // tRPC local-caller proxy returns an async iterable directly from
  // `.subscribe(input)` (see `proxyFromCaller` in remote/client).
  // Remote proxies expose the `{onData,onError,onComplete}` handler
  // shape. Branch so both paths emit the same lines + honour SIGINT.
  // Cast to relax the single-argument subscribe surface — the local
  // caller proxy accepts a single input and returns an AsyncGenerator.
  const subscribeFn = client.compositeStatus.subscribe as unknown as (
    ...args: unknown[]
  ) => unknown;
  let streamable: unknown;
  try {
    streamable = subscribeFn({ name });
  } catch (err) {
    process.stderr.write(`composite status: ${(err as Error).message}\n`);
    return 1;
  }

  if (
    streamable &&
    typeof streamable === "object" &&
    Symbol.asyncIterator in (streamable as Record<PropertyKey, unknown>)
  ) {
    return await streamStatusLocal(streamable as AsyncIterable<unknown>);
  }

  return await streamStatusRemote(subscribeFn, name);
}
