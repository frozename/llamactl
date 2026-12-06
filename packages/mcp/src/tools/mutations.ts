import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { env as envMod, presets, workloadRuntime } from "@llamactl/core";
import {
  agentConfig,
  type ClusterNode,
  config as kubecfg,
  nodeRunKnobScopeWarnings,
  noderunSchema,
  noderunStore,
  opsChatStopRefusal,
  router,
  workloadStore,
} from "@llamactl/remote";
import { appendAudit, toTextContent } from "@novaproto/mcp-shared";
import { z } from "zod";

import {
  PRESET_ENUM,
  PROFILE_ENUM,
  SERVER_SLUG,
  withQualificationStage,
  type WorkloadDeleteDryRunResult,
} from "./shared.js";

const SAFE_WORKLOAD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function registerMutationTools(server: McpServer): void {
  registerNodeAdd(server);
  registerNodeRemove(server);
  registerWorkloadApply(server);
  registerWorkloadDelete(server);
  registerCatalogPromote(server);
  registerCatalogPromoteDelete(server);
}

function registerWorkloadApply(server: McpServer): void {
  server.registerTool(
    "llamactl.workload.apply",
    {
      title: "Apply a workload manifest",
      description:
        "Apply a ModelRun or ModelHost manifest (YAML) to its target node: validate, run admission, place + start the server, and persist the manifest to the workloads store. `dryRun: true` validates and reports the parsed kind/name/node without applying. The narrow single-workload counterpart to llamactl.composite.apply — prefer this for single-model or single-service asks. A restart or eviction the node stop fence refuses (`StopRefused`, `EvictVictimBusy`, `EvictSessionActive`, `EvictSessionUnknown`) comes back as a tool error (`isError`) with code `apply_refused`: the server keeps running its current spec and a refusal never releases sessions, so the overrides are `llamactl residency release-session` and `llamactl residency force-unload`. When the parsed rel's routing stage (catalog stage with qualification pin/applied overrides, #518) is experimental or degraded, the `dryRun` `would` preview also carries `qualificationStage`: an experimental rel is served only on an exact model pin, and a degraded one is served but ranked behind healthy routes. For an enabled ModelRun (not `spec.gateway`) or an enabled ModelHost, the `dryRun` result also carries a top-level `knobScopeWarnings` list: the `nodeRunKnobScopeMismatch` text for each mis-scoped NodeRun in the local NodeRun store named `spec.node` or with spec.node equal to `spec.node`, sorted by `metadata.name`; it is omitted when there are none, `would` is unchanged, the wet apply carries no such field, and nothing is refused. The `dryRun` result also carries a top-level `inertKnobWarnings` list, after any `knobScopeWarnings`, under the same enabled ModelRun/ModelHost condition: the `nodeRunInertKnobWarnings` text for the NodeRun in the local store whose `metadata.name` equals `spec.node` when it sets spec.budget.memoryGiB next to spec.residency.safetyMarginRatio; it is omitted when there is none or the store cannot be read, `would` is unchanged and the wet apply carries no such field. Other previews are unchanged. A verified eviction the NodeRun residency policy refuses (`EvictMinResidency`, `EvictMinResidencyUnknown`, `EvictCooldown`, `EvictCooldownUnknown`) also comes back as an `isError` tool error with code `apply_refused` and the message `workloadApply refused by the residency policy (<reason>): <message>`: nothing was evicted, stopped or started, and the overrides are waiting for the retry time in the message or changing spec.residency minResidencySeconds / switchCooldownSeconds. On a wet apply the agent's workloadApply procedure throws these refusals as a refusing to evict error instead of returning a status (ModelRun and ModelHost alike); the tool maps that thrown residency-policy refusal to the same isError apply_refused result and writes an audit row with ok: false, the code and the reason; this thrown-error mapping covers only these four residency-policy reasons.",
      inputSchema: {
        yaml: z.string().min(1).describe("Raw YAML body of a ModelRun or ModelHost manifest."),
        dryRun: z.boolean().default(false),
      },
    },
    async (input) => {
      const { yaml, dryRun } = input;
      if (dryRun) return workloadApplyDryRun(input);
      const caller = router.createCaller({});
      let result: unknown;
      try {
        result = await caller.workloadApply({ yaml });
      } catch (err) {
        // Part of #519: on a real wet apply the router's applyAgentWorkload
        // throws TRPCError(INTERNAL_SERVER_ERROR, result.error) for these
        // refusals — evictRefusalResult sets ApplyResult.error, and the
        // ModelHost path returns {ok:false,error} — so the returned-status
        // mapping in workloadApplyToolResult never sees them; map the
        // thrown text instead.
        const refusal = workloadApplyThrownResidencyRefusal(err);
        if (refusal === null) throw err;
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.workload.apply",
          input: { dryRun, bytes: yaml.length },
          dryRun: false,
          result: {
            ok: false,
            code: "apply_refused",
            name: manifestName(yaml),
            reason: refusal.reason,
          },
        });
        return {
          ...toTextContent({ ok: false, code: "apply_refused", error: refusal.message }),
          isError: true,
        };
      }
      const { response, audit } = workloadApplyToolResult(result);
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.workload.apply",
        input: { dryRun, bytes: yaml.length },
        dryRun: false,
        result: audit,
      });
      return response;
    },
  );
}

function workloadApplyDryRun(input: {
  yaml: string;
  dryRun: boolean;
}): ReturnType<typeof toTextContent> {
  const { yaml, dryRun } = input;
  let preview: { kind: string; name: string; node: string };
  let parsed: unknown;
  try {
    const manifest = workloadStore.parseManifestYaml(yaml) as {
      kind: string;
      metadata: { name: string };
      spec: { node: string };
    };
    parsed = manifest;
    preview = { kind: manifest.kind, name: manifest.metadata.name, node: manifest.spec.node };
  } catch (err) {
    appendAudit({
      server: SERVER_SLUG,
      tool: "llamactl.workload.apply",
      input: { dryRun },
      dryRun: true,
      result: { error: (err as Error).message },
    });
    return toTextContent({
      ok: false,
      error: `invalid workload manifest: ${(err as Error).message}`,
    });
  }
  appendAudit({
    server: SERVER_SLUG,
    tool: "llamactl.workload.apply",
    input: { dryRun, ...preview },
    dryRun: true,
  });
  const rel = dryRunManifestRel(parsed);
  // Part of #518: the same routing stage the fleet reads flag, keyed by the
  // rel the manifest itself names. A signal for the consumer only — it
  // never changes routing or what the wet apply below does.
  const stage =
    rel === undefined
      ? undefined
      : workloadRuntime.catalogQualificationStages(envMod.resolveEnv()).get(rel);
  // Part of #519: the same knob-scope and inert-knob warnings the CLI
  // apply prints, as top-level preview fields. `would`, `message` and the
  // audit row above are untouched and the wet path below never carries
  // either field.
  const { knobScope: knobScopeWarnings, inert } = dryRunNodeRunKnobWarnings(parsed);
  return toTextContent({
    dryRun: true,
    would: {
      ...preview,
      ...(stage === "experimental" || stage === "degraded" ? { qualificationStage: stage } : {}),
    },
    message: `would apply ${preview.kind} ${preview.name} on node ${preview.node}`,
    ...(knobScopeWarnings.length > 0 ? { knobScopeWarnings } : {}),
    ...(inert.length > 0 ? { inertKnobWarnings: inert } : {}),
  });
}

// Part of #519: the dry-run mirror of the CLI apply's knob-scope and
// inert-knob warnings. The manifest is unvalidated here, so the schema
// defaults (enabled true, gateway false) are read off the raw spec, and a
// NodeRun store that cannot be read gives no warnings rather than turning the
// preview into an error.
function dryRunNodeRunKnobWarnings(manifest: unknown): { knobScope: string[]; inert: string[] } {
  const record = asRecord(manifest);
  if (record === null) return { knobScope: [], inert: [] };
  const spec = asRecord(record["spec"]);
  const node = spec?.["node"];
  if (spec === null || typeof node !== "string" || node === "") {
    return { knobScope: [], inert: [] };
  }
  const kind = record["kind"];
  const counted =
    spec["enabled"] !== false &&
    (kind === "ModelRun" ? spec["gateway"] !== true : kind === "ModelHost");
  if (!counted) return { knobScope: [], inert: [] };
  try {
    const runs = noderunStore.listNodeRuns();
    const knobScope = nodeRunKnobScopeWarnings(node, runs);
    const selected = runs.find((run) => run.metadata.name === node);
    const inert = selected !== undefined ? noderunSchema.nodeRunInertKnobWarnings(selected) : [];
    return { knobScope, inert };
  } catch {
    return { knobScope: [], inert: [] };
  }
}

// The rel a dry-run manifest targets: a ModelHost's first hosted rel, otherwise
// the target value. The manifest is unvalidated here (an invalid one never gets
// this far, but a valid one may omit either field), so anything unexpected
// gives no rel instead of throwing.
function dryRunManifestRel(manifest: unknown): string | undefined {
  const record = asRecord(manifest);
  if (record === null) return undefined;
  const spec = asRecord(record["spec"]);
  if (spec === null) return undefined;
  if (record["kind"] === "ModelHost") {
    const hosted = spec["hostedModels"];
    const rel = Array.isArray(hosted) ? asRecord(hosted[0])?.["rel"] : undefined;
    return typeof rel === "string" ? rel : undefined;
  }
  const value = asRecord(spec["target"])?.["value"];
  return typeof value === "string" ? value : undefined;
}

// Mirrors APPLY_FENCE_REASONS in the remote ops-chat dispatcher: the MCP audit
// row names the condition reason next to the refusal code. `EvictStopRefused`
// is excluded on purpose: eviction writes it for a `stopped: false` reply that
// carries no recognised fence reason, so nothing attributes it to the stop
// fence and it stays an ordinary eviction failure rather than apply_refused.
const APPLY_FENCE_REASONS = new Set([
  "StopRefused",
  "EvictVictimBusy",
  "EvictSessionActive",
  "EvictSessionUnknown",
]);

// The NodeRun spec.residency evict gates written by checkEvictMinResidency and
// checkEvictSwitchCooldown in packages/remote/src/workload/apply.ts (Part of
// #519). They are not stop-fence refusals, so they stay out of
// APPLY_FENCE_REASONS.
const EVICT_RESIDENCY_POLICY_REASONS = new Set([
  "EvictMinResidency",
  "EvictMinResidencyUnknown",
  "EvictCooldown",
  "EvictCooldownUnknown",
]);

// Part of #519: the four residency policy evict refusals as the router throws
// them on a wet apply — evictRefusalMessage renders the why into
// `refusing to evict '<target>': <why>; no eviction, stop, or start was
// attempted`, and applyAgentWorkload turns that into a TRPCError whose
// .message carries the whole refusal text. The why group is greedy so an inner
// `; ` (the unknown-readiness texts contain one) survives.
const THROWN_EVICT_REFUSAL_RE =
  /^refusing to evict '[^']*': ([\s\S]*); no eviction, stop, or start was attempted$/;
const THROWN_EVICT_WHY_PATTERNS: readonly [RegExp, string][] = [
  [
    /^it has been ready for \d+s, under the node's minResidencySeconds of \d+; retry in \d+s$/,
    "EvictMinResidency",
  ],
  [/^its residency readiness could not be verified \([\s\S]*\)$/, "EvictMinResidencyUnknown"],
  [
    /^the node's last profile switch was \d+s ago, under the node's switchCooldownSeconds of \d+; retry in \d+s$/,
    "EvictCooldown",
  ],
  [/^its node's last profile switch could not be verified \([\s\S]*\)$/, "EvictCooldownUnknown"],
];

export function workloadApplyThrownResidencyRefusal(
  error: unknown,
): { reason: string; message: string } | null {
  if (!(error instanceof Error)) return null;
  const message: string = error.message;
  const match = THROWN_EVICT_REFUSAL_RE.exec(message);
  if (match === null) return null;
  const why = match[1];
  if (why === undefined) return null;
  for (const [pattern, reason] of THROWN_EVICT_WHY_PATTERNS) {
    if (!pattern.test(why)) continue;
    if (!EVICT_RESIDENCY_POLICY_REASONS.has(reason)) continue;
    return {
      reason,
      message: `workloadApply refused by the residency policy (${reason}): ${message}`,
    };
  }
  return null;
}

// Best-effort metadata.name for the audit row of a thrown refusal: the apply
// never persisted, but the caller's YAML still names the workload.
function manifestName(yaml: string): string | null {
  try {
    const metadata = asRecord(asRecord(workloadStore.parseManifestYaml(yaml))?.["metadata"]);
    const parsed = metadata?.["name"];
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

function applyStatusConditions(result: unknown): Record<string, unknown>[] {
  const status = asRecord(asRecord(result)?.["status"]);
  const conditions = status?.["conditions"];
  if (!Array.isArray(conditions)) return [];
  return conditions.filter((entry): entry is Record<string, unknown> => asRecord(entry) !== null);
}

function applyResultName(result: unknown): string | null {
  const name = asRecord(result)?.["name"];
  return typeof name === "string" ? name : null;
}

function applyFenceReason(result: unknown): string | null {
  for (const condition of applyStatusConditions(result)) {
    if (condition["status"] !== "False") continue;
    const reason = condition["reason"];
    if (typeof reason === "string" && APPLY_FENCE_REASONS.has(reason)) return reason;
  }
  return null;
}

function residencyPolicyRefusal(result: unknown): { reason: string; message: string } | null {
  for (const condition of applyStatusConditions(result)) {
    if (condition["status"] !== "False") continue;
    const reason = condition["reason"];
    if (typeof reason === "string" && EVICT_RESIDENCY_POLICY_REASONS.has(reason)) {
      const message = condition["message"];
      const base = `workloadApply refused by the residency policy (${reason})`;
      return {
        reason,
        message: typeof message === "string" && message !== "" ? `${base}: ${message}` : base,
      };
    }
  }
  return null;
}

/**
 * The `workloadApply` procedure has no `error` field, so a restart or an
 * eviction the node stop fence refused would otherwise reach the model as a
 * clean `unchanged`/`pending` payload. A fence condition turns the tool result
 * into an `isError` envelope carrying the shared refusal code and message, and
 * the audit row records the refusal instead of the raw result (#520).
 */
export function workloadApplyToolResult(result: unknown): {
  response: ReturnType<typeof toTextContent> & { isError?: true };
  audit: Record<string, unknown>;
} {
  const refusal = opsChatStopRefusal("llamactl.workload.apply", {}, result);
  if (refusal !== null) {
    return {
      response: {
        ...toTextContent({
          ...(result as object),
          ok: false,
          code: refusal.code,
          error: refusal.message,
        }),
        isError: true,
      },
      audit: {
        ok: false,
        code: refusal.code,
        name: applyResultName(result),
        reason: applyFenceReason(result),
      },
    };
  }
  const residencyRefusal = residencyPolicyRefusal(result);
  if (residencyRefusal !== null) {
    return {
      response: {
        ...toTextContent({
          ...(result as object),
          ok: false,
          code: "apply_refused",
          error: residencyRefusal.message,
        }),
        isError: true,
      },
      audit: {
        ok: false,
        code: "apply_refused",
        name: applyResultName(result),
        reason: residencyRefusal.reason,
      },
    };
  }
  return { response: toTextContent(result), audit: { name: applyResultName(result) } };
}

function registerNodeAdd(server: McpServer): void {
  server.registerTool(
    "llamactl.node.add",
    {
      title: "Add a node from a bootstrap blob",
      description:
        "Ingest a `llamactl agent init` bootstrap blob and register the new node in the current cluster's kubeconfig. `dryRun: true` decodes the blob and previews the resulting node entry without writing. Does NOT probe reachability — chain with nova.ops.healthcheck after a wet-run to confirm.",
      inputSchema: {
        name: z.string().min(1),
        bootstrap: z.string().min(1).describe("base64 blob emitted by `llamactl agent init`"),
        dryRun: z.boolean().default(false),
      },
    },
    (input) => {
      const { name, bootstrap, dryRun } = input;
      let decoded: ReturnType<typeof agentConfig.decodeBootstrap>;
      try {
        decoded = agentConfig.decodeBootstrap(bootstrap);
      } catch (err) {
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.node.add",
          input: { name, dryRun },
          dryRun,
          result: { error: (err as Error).message },
        });
        return toTextContent({
          ok: false,
          error: `invalid bootstrap blob: ${(err as Error).message}`,
        });
      }
      const entry: ClusterNode = {
        name,
        endpoint: decoded.url,
        certificateFingerprint: decoded.fingerprint,
        ...(decoded.certificate ? { certificate: decoded.certificate } : {}),
      };
      if (dryRun) {
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.node.add",
          input: { name, dryRun },
          dryRun: true,
        });
        return toTextContent({
          dryRun: true,
          node: {
            name: entry.name,
            endpoint: entry.endpoint,
            fingerprint: entry.certificateFingerprint,
          },
          message: `would add node ${name} pointing at ${decoded.url}`,
        });
      }
      let cfg = kubecfg.loadConfig();
      const ctx = cfg.contexts.find((c) => c.name === cfg.currentContext);
      if (!ctx) {
        return toTextContent({ ok: false, error: "no current context in kubeconfig" });
      }
      cfg = {
        ...cfg,
        users: cfg.users.map((u) => (u.name === ctx.user ? { ...u, token: decoded.token } : u)),
      };
      cfg = kubecfg.upsertNode(cfg, ctx.cluster, entry);
      // eslint-disable-next-line no-warning-comments
      // TODO(kubeconfig-rmw): migrate to mutateConfig.
      kubecfg.saveConfig(cfg);
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.node.add",
        input: { name, dryRun },
        dryRun: false,
        result: { ok: true, name, endpoint: decoded.url },
      });
      return toTextContent({
        ok: true,
        name,
        endpoint: decoded.url,
        fingerprint: decoded.fingerprint,
      });
    },
  );
}

function registerNodeRemove(server: McpServer): void {
  server.registerTool(
    "llamactl.node.remove",
    {
      title: "Remove a node from the current cluster",
      description:
        "Drop a node from kubeconfig (`~/.llamactl/config`). No-op if absent. Does NOT stop running workloads on that node — chain with workload.delete or drain-node. `dryRun: true` previews without writing.",
      inputSchema: {
        name: z.string().min(1),
        dryRun: z.boolean().default(false),
      },
    },
    (input) => {
      const { name, dryRun } = input;
      const cfg = kubecfg.loadConfig();
      const ctx = cfg.contexts.find((c) => c.name === cfg.currentContext);
      const cluster = cfg.clusters.find((c) => c.name === ctx?.cluster);
      const match = cluster?.nodes.find((n) => n.name === name);
      if (dryRun) {
        appendAudit({ server: SERVER_SLUG, tool: "llamactl.node.remove", input, dryRun: true });
        return toTextContent({
          dryRun: true,
          found: !!match,
          node: match ?? null,
          message: match
            ? `would remove node ${name} from cluster ${cluster?.name ?? "?"}`
            : `no node named ${name} in the current cluster`,
        });
      }
      if (!match || !cluster) {
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.node.remove",
          input,
          dryRun: false,
          result: { removed: false },
        });
        return toTextContent({ ok: true, removed: false, node: null });
      }
      const next = kubecfg.removeNode(cfg, cluster.name, name);
      // eslint-disable-next-line no-warning-comments
      // TODO(kubeconfig-rmw): migrate to mutateConfig.
      kubecfg.saveConfig(next);
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.node.remove",
        input,
        dryRun: false,
        result: { removed: true },
      });
      return toTextContent({ ok: true, removed: true, node: match });
    },
  );
}

function registerWorkloadDelete(server: McpServer): void {
  server.registerTool(
    "llamactl.workload.delete",
    {
      title: "Remove a workload manifest",
      description:
        "Delete the persisted workload manifest from the configured workloads directory (LLAMACTL_WORKLOADS_DIR, else $DEV_STORAGE/workloads, else ~/.llamactl/workloads). Does NOT stop the server — that's a separate imperative operation. Dry-run reports what the wet-run would have removed. When the manifest's rel routing stage (catalog stage with qualification pin/applied overrides, #518) is experimental or degraded, the dry-run result also carries `qualificationStage`: an experimental rel is served only on an exact model pin, and a degraded one is served but ranked behind healthy routes. Other results are unchanged.",
      inputSchema: {
        name: z.string().min(1).describe("metadata.name of the manifest"),
        dryRun: z.boolean().default(false),
      },
    },
    (input) => {
      const { name, dryRun } = input;
      if (!SAFE_WORKLOAD_NAME_RE.test(name) || name.includes("..")) {
        return toTextContent({ ok: false, error: "invalid workload name" });
      }
      const manifests = workloadStore.listAnyWorkloadsForAdmission();
      const match = manifests.find((m) => m.metadata.name === name);
      const manifest = match ? workloadStore.loadWorkloadByNameAny(name) : null;
      if (dryRun) {
        appendAudit({ server: SERVER_SLUG, tool: "llamactl.workload.delete", input, dryRun: true });
        const result = {
          dryRun: true,
          found: !!match,
          kind: manifest?.kind ?? null,
          node: match?.spec.node ?? null,
          rel: match?.spec.target.value ?? null,
          message: match
            ? `would remove manifest ${name} (kind=${manifest?.kind ?? "unknown"}, node=${match.spec.node}, rel=${match.spec.target.value})`
            : `no manifest named ${name}`,
        } satisfies WorkloadDeleteDryRunResult;
        if (!match) {
          return toTextContent(result);
        }
        // Part of #518: a consumer signal only, keyed by the same rel
        // workload.list uses (target.value, which for a ModelHost is its
        // projected first hosted rel). It never changes routing or what the
        // wet delete does.
        const stage = workloadRuntime
          .catalogQualificationStages(envMod.resolveEnv())
          .get(match.spec.target.value);
        return toTextContent(
          stage === "experimental" || stage === "degraded"
            ? { ...result, qualificationStage: stage }
            : result,
        );
      }
      const removed = workloadStore.deleteWorkload(name);
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.workload.delete",
        input,
        dryRun: false,
        result: { removed, found: !!match },
      });
      return toTextContent({ ok: true, removed, manifest });
    },
  );
}

/** Routing stages for the promote results: the catalog stage with the
 *  qualification `pin`/`applied` overrides overlaid (#518). Overlay rules stay
 *  in core (`catalogQualificationStages`). */
function promotionStages(
  resolved: ReturnType<typeof envMod.resolveEnv>,
): ReadonlyMap<string, string> {
  return workloadRuntime.catalogQualificationStages(resolved);
}

function registerCatalogPromote(server: McpServer): void {
  server.registerTool(
    "llamactl.catalog.promote",
    {
      title: "Promote a rel to a (profile, preset) slot",
      description:
        "Write a preset override so `llamactl resolve --preset <preset>` on `--profile <profile>` picks this rel. Accepts `dryRun: true` to preview without writing. Rows and the prior/next previews whose rel's routing stage (catalog stage with qualification pin/applied overrides, #518) is experimental or degraded carry `qualificationStage`: an experimental promotion is inert (resolvePreset skips it) and a degraded one is still served but demoted. Other rows are unchanged.",
      inputSchema: {
        profile: PROFILE_ENUM,
        preset: PRESET_ENUM,
        rel: z.string().min(1).describe("repo/file.gguf path the preset should resolve to"),
        dryRun: z.boolean().default(false),
      },
    },
    (input) => {
      const { profile, preset, rel, dryRun } = input;
      const resolved = envMod.resolveEnv();
      const file = resolved.LOCAL_AI_PRESET_OVERRIDES_FILE;
      const before = presets.readPresetOverrides(file);
      const stages = promotionStages(resolved);
      if (dryRun) {
        const payload = promoteDryRunPayload(file, before, profile, preset, rel, stages);
        appendAudit({ server: SERVER_SLUG, tool: "llamactl.catalog.promote", input, dryRun: true });
        return toTextContent(payload);
      }
      return promoteWet(input, profile, preset, rel, file, stages);
    },
  );
}

function promoteDryRunPayload(
  file: string,
  before: ReturnType<typeof presets.readPresetOverrides>,
  profile: z.infer<typeof PROFILE_ENUM>,
  preset: z.infer<typeof PRESET_ENUM>,
  rel: string,
  stages: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const prior = before.find((r) => r.profile === profile && r.preset === preset);
  const preview = {
    dryRun: true,
    file,
    prior: prior ? withQualificationStage(prior, stages) : null,
    next: withQualificationStage({ profile, preset, rel }, stages),
  };
  const refused = presets.presetPromotionRefusal(rel);
  if (refused !== null) {
    return {
      ...preview,
      refused,
      message: `would refuse (${profile}, ${preset}) → ${rel}: ${refused}`,
    };
  }
  return {
    ...preview,
    message: prior
      ? `would replace ${prior.rel} with ${rel} for (${profile}, ${preset})`
      : `would add (${profile}, ${preset}) → ${rel}`,
  };
}

function promoteWet(
  input: {
    profile: z.infer<typeof PROFILE_ENUM>;
    preset: z.infer<typeof PRESET_ENUM>;
    rel: string;
    dryRun: boolean;
  },
  profile: z.infer<typeof PROFILE_ENUM>,
  preset: z.infer<typeof PRESET_ENUM>,
  rel: string,
  file: string,
  stages: ReadonlyMap<string, string>,
): ReturnType<typeof toTextContent> {
  try {
    presets.writePresetOverride(profile, preset, rel);
  } catch (err) {
    if (err instanceof presets.ExperimentalPresetPromotionError) {
      const message = err.message;
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.catalog.promote",
        input,
        dryRun: false,
        result: { ok: false, error: message },
      });
      return toTextContent({ ok: false, error: message });
    }
    throw err;
  }
  const after = presets.readPresetOverrides(file);
  appendAudit({
    server: SERVER_SLUG,
    tool: "llamactl.catalog.promote",
    input,
    dryRun: false,
    result: { ok: true, rows: after.length },
  });
  return toTextContent({
    ok: true,
    promotions: presets.flagPromotionStages(after, stages),
  });
}

function registerCatalogPromoteDelete(server: McpServer): void {
  server.registerTool(
    "llamactl.catalog.promoteDelete",
    {
      title: "Clear a (profile, preset) promotion",
      description:
        "Remove the override row at (profile, preset). No-op if absent. Accepts `dryRun: true`. Rows and the dry-run prior preview whose rel's routing stage (catalog stage with qualification pin/applied overrides, #518) is experimental or degraded carry `qualificationStage`: an experimental promotion is inert (resolvePreset skips it) and a degraded one is still served but demoted. Other rows are unchanged.",
      inputSchema: {
        profile: PROFILE_ENUM,
        preset: PRESET_ENUM,
        dryRun: z.boolean().default(false),
      },
    },
    (input) => {
      const { profile, preset, dryRun } = input;
      const resolved = envMod.resolveEnv();
      const file = resolved.LOCAL_AI_PRESET_OVERRIDES_FILE;
      const before = presets.readPresetOverrides(file);
      const match = before.find((r) => r.profile === profile && r.preset === preset);
      if (dryRun) {
        appendAudit({
          server: SERVER_SLUG,
          tool: "llamactl.catalog.promoteDelete",
          input,
          dryRun: true,
        });
        return toTextContent({
          dryRun: true,
          prior: match ? withQualificationStage(match, promotionStages(resolved)) : null,
          message: match
            ? `would remove (${profile}, ${preset}) → ${match.rel}`
            : `no promotion found for (${profile}, ${preset}) — no-op`,
        });
      }
      const removed = presets.deletePresetOverride(profile, preset);
      const after = presets.readPresetOverrides(file);
      appendAudit({
        server: SERVER_SLUG,
        tool: "llamactl.catalog.promoteDelete",
        input,
        dryRun: false,
        result: { removed, rows: after.length },
      });
      return toTextContent({
        ok: true,
        removed,
        promotions: presets.flagPromotionStages(after, promotionStages(resolved)),
      });
    },
  );
}
