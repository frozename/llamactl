import { env as envMod, workloadRuntime } from "@llamactl/core";
import {
  invalidNodeRunWarnings,
  config as kubecfg,
  nodeRunKnobScopeWarnings,
  noderunSchema,
  noderunStore,
  workloadApply,
  type workloadSchema,
  workloadStatusEndpoint,
  workloadStore,
} from "@llamactl/remote";

import { getNodeClientByName, resolveEffectiveNodeName } from "../dispatcher.js";
import { required } from "../required.js";
import { modelSourceFlag } from "./_model-source-flags.js";
import { nodeRunBudgetLookup, nodeRunResidencyLookup } from "./noderun-helpers.js";

const USAGE = `Usage: llamactl expose <target> [--node <name>]
                      [--name <workload>] [--extra-args="..."]
                      [--timeout=<s>] [--json]

Deploy a model on a node as a declarative workload and print the URL
an OpenAI-compatible client (ember synth, etc.) should use.

Equivalent to:
  1. write a minimal ModelRun manifest targeting <node>
  2. llamactl apply -f <manifest>
  3. print the advertisedEndpoint the node reports after startup

\`<target>\` is either a rel path (e.g. org/model-Q4_K_M.gguf) or a
preset alias (fast | balanced | best | vision | …) the target node
can resolve. When --node is omitted, uses the current-context's
defaultNode.

Flags:
  --node <n>         node to deploy on
  --name <w>         workload manifest name; defaults to a slug of target
  --extra-args="..." forwarded to llama-server verbatim, except the
                     model-source flags -m/--model, -mu/--model-url,
                     -hf/-hfr/--hf-repo and -dr/--docker-repo (inline =
                     and _ spellings included), which are refused with
                     exit 1 before the manifest is written
  --timeout=<s>      startServer timeout (default 60)
  --json             machine-readable output

When <target> is a rel whose routing stage (catalog stage with qualification
pin/applied overrides, #518) is experimental or degraded, the summary prints
'qualification=<stage>' after the manifest line and --json adds
'qualificationStage'.

An experimental rel is served only on an exact model pin, so clients must
request that rel by name. A degraded rel is still served but ranked behind
healthy routes.

The stage is read from this machine's catalog and overrides file, even with
--node naming another node. A preset alias target is never flagged.

Before admission, expose prints NodeRun advisories for --node on stderr as
'expose: warning:' lines: mis-scoped knobs first, then NodeRun files for the
node that failed validation (their declared budget and residency policy are
ignored), then knobs made inert by an explicit budget. They never change
stdout, --json output or the exit code, and nothing is refused.
`;

interface ExposeFlags {
  target: string;
  node: string;
  workloadName: string;
  extraArgs: string[];
  timeoutSeconds: number;
  json: boolean;
}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 63) || "expose"
  );
}

interface ExposeParseState {
  target: string;
  nodeFlag: string | null;
  workloadName: string | null;
  extraArgs: string[];
  timeoutSeconds: number;
  json: boolean;
}

type ExposeArgStep = { next: number } | { error: string };

export interface ExposeDeps {
  applyOne?: typeof workloadApply.applyOne | undefined;
  listNodeRuns?: typeof noderunStore.listNodeRuns | undefined;
  getNodeClientByName?: typeof getNodeClientByName | undefined;
  loadConfig?: typeof kubecfg.loadConfig | undefined;
  resolveNode?: typeof kubecfg.resolveNode | undefined;
  saveWorkload?: typeof workloadStore.saveWorkload | undefined;
}

function splitExtraArgs(raw: string): string[] {
  return raw.trim().length > 0 ? raw.trim().split(/\s+/) : [];
}

/** Space-separated value flags (--node <n>, --name <w>, --extra-args "..."). */
function applyValueExposeFlag(
  arg: string,
  args: string[],
  i: number,
  state: ExposeParseState,
): ExposeArgStep | null {
  if (arg === "--node" || arg === "-n") {
    state.nodeFlag = args[i + 1] ?? "";
    if (!state.nodeFlag) return { error: "expose: --node requires a value" };
    return { next: i + 2 };
  }
  if (arg === "--name") {
    state.workloadName = args[i + 1] ?? "";
    if (!state.workloadName) return { error: "expose: --name requires a value" };
    return { next: i + 2 };
  }
  if (arg === "--extra-args") {
    state.extraArgs = splitExtraArgs(args[i + 1] ?? "");
    return { next: i + 2 };
  }
  return null;
}

/** Inline `--key=value` flags. True → handled; false → not an inline flag. */
function applyInlineExposeFlag(arg: string, state: ExposeParseState): boolean | { error: string } {
  if (arg.startsWith("--node=")) {
    state.nodeFlag = arg.slice("--node=".length);
    return true;
  }
  if (arg.startsWith("--name=")) {
    state.workloadName = arg.slice("--name=".length);
    return true;
  }
  if (arg.startsWith("--extra-args=")) {
    state.extraArgs = splitExtraArgs(arg.slice("--extra-args=".length));
    return true;
  }
  if (arg.startsWith("--timeout=")) {
    const n = Number.parseInt(arg.slice("--timeout=".length), 10);
    if (!Number.isFinite(n) || n <= 0) {
      return { error: `expose: invalid --timeout: ${arg}` };
    }
    state.timeoutSeconds = n;
    return true;
  }
  return false;
}

function applyExposePositional(arg: string, i: number, state: ExposeParseState): ExposeArgStep {
  if (arg.startsWith("-")) {
    return { error: `expose: unknown flag ${arg}` };
  }
  if (!state.target) {
    state.target = arg;
    return { next: i + 1 };
  }
  return { error: `expose: unexpected positional ${arg}` };
}

function applyExposeArg(args: string[], i: number, state: ExposeParseState): ExposeArgStep {
  const arg = required(args[i]);
  if (arg === "--json") {
    state.json = true;
    return { next: i + 1 };
  }
  if (arg === "-h" || arg === "--help") return { error: "help" };
  const valueFlag = applyValueExposeFlag(arg, args, i, state);
  if (valueFlag !== null) return valueFlag;
  const inline = applyInlineExposeFlag(arg, state);
  if (typeof inline === "object") return inline;
  if (inline) return { next: i + 1 };
  return applyExposePositional(arg, i, state);
}

function parseFlags(args: string[]): ExposeFlags | { error: string } {
  const state: ExposeParseState = {
    target: "",
    nodeFlag: null,
    workloadName: null,
    extraArgs: [],
    timeoutSeconds: 60,
    json: false,
  };

  let i = 0;
  while (i < args.length) {
    const step = applyExposeArg(args, i, state);
    if ("error" in step) return step;
    i = step.next;
  }

  if (!state.target) return { error: "expose: missing <target>" };
  const node = state.nodeFlag ?? resolveEffectiveNodeName();
  const name = state.workloadName ?? slug(state.target);
  return {
    target: state.target,
    node,
    workloadName: name,
    extraArgs: state.extraArgs,
    timeoutSeconds: state.timeoutSeconds,
    json: state.json,
  };
}

/**
 * Part of #518, consumer signal only: the routing stage behind the two stages
 * that change serving (experimental needs an exact pin, degraded ranks behind
 * healthy routes). Never touches the manifest, the apply or the exit code.
 */
function exposeStageFlag(
  targetKind: "rel" | "alias",
  target: string,
): { qualificationStage?: "experimental" | "degraded" } {
  if (targetKind !== "rel") return {};
  const stage = workloadRuntime.catalogQualificationStages(envMod.resolveEnv()).get(target);
  return stage === "experimental" || stage === "degraded" ? { qualificationStage: stage } : {};
}

// Part of #519: advisory only, and it also covers the invalid-file and the
// inert-knob advisories. The same nodeRunKnobScopeMismatch, invalidNodeRunWarning
// and nodeRunInertKnobWarnings texts that `llamactl apply -f` and residencyStatus
// report — the invalid advisory matches metadata.name, spec.node or <node>.yaml —
// reach stderr as `expose: warning:` lines, scope first, before admission and in
// human and --json mode alike. A listing failure is not an outcome change: it
// warns about nothing.
function writeNodeRunKnobScopeWarnings(node: string, deps: ExposeDeps): void {
  let warnings: string[];
  try {
    const nodeRuns = (deps.listNodeRuns ?? noderunStore.listNodeRuns)();
    const selected = nodeRuns.find((run) => run.metadata.name === node);
    warnings = [
      ...nodeRunKnobScopeWarnings(node, nodeRuns),
      ...invalidNodeRunWarnings(node, noderunStore.listInvalidNodeRuns()),
      ...(selected === undefined ? [] : noderunSchema.nodeRunInertKnobWarnings(selected)),
    ];
  } catch {
    return;
  }
  for (const warning of warnings) {
    process.stderr.write(`expose: warning: ${warning}\n`);
  }
}

export async function runExpose(args: string[], deps: ExposeDeps = {}): Promise<number> {
  const parsed = parseFlags(args);
  if ("error" in parsed) {
    const stream = parsed.error === "help" ? process.stdout : process.stderr;
    stream.write(USAGE);
    return parsed.error === "help" ? 0 : 1;
  }

  const { target, node, workloadName, extraArgs, timeoutSeconds, json } = parsed;

  const override = modelSourceFlag(extraArgs);
  if (override !== null) {
    process.stderr.write(
      `expose: --extra-args cannot carry ${override}; llama-server takes its model from <target> (${target}), the rel the #517 exclusive residency-group gate checks\n`,
    );
    return 1;
  }

  // A rel looks like "<repo-dir>/<file>.gguf"; anything else is treated
  // as a preset alias that the target node resolves locally.
  const targetKind: "rel" | "alias" =
    target.endsWith(".gguf") || target.includes("/") ? "rel" : "alias";

  const manifest: workloadSchema.ModelRun = {
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name: workloadName, labels: {}, annotations: {} },
    spec: {
      node,
      enabled: true,
      target: { kind: targetKind, value: target },
      extraArgs,
      workers: [],
      restartPolicy: "Always",
      timeoutSeconds,
      gateway: false,
      allowExternalBind: false,
    },
  };

  writeNodeRunKnobScopeWarnings(node, deps);

  const result = await applyExposeManifest(manifest, deps);
  if (result === null) return 1;
  if (result.error) {
    process.stderr.write(`expose: ${result.error}\n`);
    return 1;
  }

  const flag = exposeStageFlag(targetKind, target);

  const persisted: workloadSchema.ModelRun = { ...manifest, status: result.statusSection };
  const save = deps.saveWorkload ?? workloadStore.saveWorkload;
  const savedPath = save(persisted);

  // Pull the advertisedEndpoint off the live node for the printed URL.
  // applyOne populated statusSection.endpoint from the startServer
  // result, but that's the bind URL; we specifically want the
  // advertised one for ember synth.
  const getClient = deps.getNodeClientByName ?? getNodeClientByName;
  const advertised = await fetchAdvertisedEndpoint(
    node,
    workloadName,
    manifest.spec.endpoint,
    getClient,
    result.statusSection.endpoint ?? null,
  );
  const openaiUrl = advertised ? `${advertised}/v1` : null;

  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          workload: workloadName,
          node,
          action: result.action,
          manifest: savedPath,
          advertisedEndpoint: advertised,
          openaiBaseUrl: openaiUrl,
          ...flag,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  printExposeSummary({ result, workloadName, node, savedPath, advertised, openaiUrl, ...flag });
  return 0;
}

async function applyExposeManifest(
  manifest: workloadSchema.ModelRun,
  deps: ExposeDeps,
): Promise<workloadApply.ApplyResult | null> {
  try {
    const applyOne = deps.applyOne ?? workloadApply.applyOne;
    const loadConfig = deps.loadConfig ?? kubecfg.loadConfig;
    const resolveNode = deps.resolveNode ?? kubecfg.resolveNode;
    const getClient = deps.getNodeClientByName ?? getNodeClientByName;
    const cfg = loadConfig();
    return await applyOne(manifest, (n) => getClient(n), undefined, undefined, {
      resolveNodeIdentity: (n) => {
        try {
          return resolveNode(cfg, n).node.endpoint || null;
        } catch {
          return null;
        }
      },
      getNodeBudgetGiB: nodeRunBudgetLookup(deps.listNodeRuns),
      getNodeResidency: nodeRunResidencyLookup(deps.listNodeRuns),
    });
  } catch (err) {
    process.stderr.write(`expose: apply failed: ${(err as Error).message}\n`);
    return null;
  }
}

async function fetchAdvertisedEndpoint(
  node: string,
  workloadName: string,
  endpoint: workloadSchema.ModelRun["spec"]["endpoint"],
  getClient: typeof getNodeClientByName,
  fallback: string | null,
): Promise<string | null> {
  try {
    // A version-skewed agent can omit the field over the wire despite the
    // non-optional static type; never clear the endpoint we already have.
    const status: { advertisedEndpoint?: string | null } = await getClient(node).serverStatus.query(
      workloadStatusEndpoint.serverStatusQueryInput(workloadName, endpoint),
    );
    return status.advertisedEndpoint ?? fallback;
  } catch {
    // Not fatal — fall back to whatever applyOne recorded.
    return fallback;
  }
}

function printExposeSummary(opts: {
  result: workloadApply.ApplyResult;
  workloadName: string;
  node: string;
  savedPath: string;
  advertised: string | null;
  openaiUrl: string | null;
  qualificationStage?: "experimental" | "degraded" | undefined;
}): void {
  const { result, workloadName, node, savedPath, advertised, openaiUrl, qualificationStage } = opts;
  process.stdout.write(`${result.action} modelrun/${workloadName} on node ${node}\n`);
  process.stdout.write(`  manifest:  ${savedPath}\n`);
  if (qualificationStage !== undefined) {
    process.stdout.write(`  qualification=${qualificationStage}\n`);
  }
  if (result.statusSection.serverPid) {
    process.stdout.write(`  pid:       ${String(result.statusSection.serverPid)}\n`);
  }
  if (advertised) process.stdout.write(`  endpoint:  ${advertised}\n`);
  if (openaiUrl) {
    process.stdout.write(`  openai:    ${openaiUrl}\n`);
    process.stdout.write("\n");
    process.stdout.write(
      `Point OpenAI-compatible clients (ember synth, etc.) at:\n  ${openaiUrl}\n`,
    );
  }
}
