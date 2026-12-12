import { currentContext, loadConfig, resolveToken } from "@llamactl/core/config/kubeconfig";
import { type ClusterNode, resolveNodeKind } from "@llamactl/core/config/schema";

import type { ApplyResult } from "../apply.js";
import type { ApplyConflict } from "../gateway-catalog/index.js";
import type { GatewayApplyOptions, GatewayHandler } from "./types.js";

import { defaultEmbersynthConfigPath, loadEmbersynthConfig } from "../../config/embersynth.js";
import {
  applyCompositeEntries,
  deriveEmbersynthEntries,
  updateGatewayCatalog,
} from "../gateway-catalog/index.js";
import { readReloadErrorPreview, releaseReloadReply } from "./reload-reply.js";

/**
 * Embersynth gateway handler.
 *
 * Contract: the manifest's `spec.target.value` names a synthetic
 * model published by embersynth — either exactly (`fusion-vision`)
 * or via the profile id it derives from (`vision` → `fusion-vision`).
 * Applying the manifest is a "tell embersynth to rediscover" action:
 *
 *   1. Confirm the synthetic model exists in embersynth.yaml. If
 *      missing → Pending + EmbersynthSyntheticMissing (operator must
 *      edit embersynth.yaml or add a profile first).
 *   2. POST <node.cloud.baseUrl>/config/reload with bearer auth.
 *      2xx → Running + endpoint=<baseUrl>/v1/chat/completions.
 *      non-2xx → Failed + EmbersynthReloadFailed.
 *      Network failure → Failed + EmbersynthReloadUnreachable.
 *
 * llamactl does not rewrite embersynth.yaml here — `llamactl
 * embersynth sync` is the dedicated mutation entry point. The
 * workload handler's role is coordinating timing (reload after
 * upstream changes land), not authoring routing config.
 */

function embersynthConflictResult(
  opts: GatewayApplyOptions,
  conflicts: ApplyConflict[],
  now: string,
): ApplyResult {
  const [c] = conflicts;
  if (!c) throw new Error("gateway conflict list unexpectedly empty");
  const reason =
    c.kind === "name" ? "EmbersynthUpstreamNameCollision" : "EmbersynthUpstreamShapeMismatch";
  const message =
    c.kind === "name"
      ? `node '${c.name}' already exists as an operator-authored embersynth node; remove it or change composite spec`
      : `node '${c.name}': ${c.detail}`;
  return pending(opts, reason, message, now);
}

async function resolveEmbersynthCatalog(
  opts: GatewayApplyOptions,
  now: string,
): Promise<{ ok: false; result: ApplyResult } | { ok: true; changed: boolean }> {
  const composite = opts.composite;
  if (!composite) return { ok: true, changed: false };
  const derived = deriveEmbersynthEntries(composite);

  // Read-modify-write under the per-kind catalog mutex. The transform
  // runs the composite-merge against a FRESH read INSIDE the lock, so a
  // concurrent teardown (`cleanupGatewayCatalogs`) can't clobber our
  // write from a stale snapshot, and we can't clobber its reduced set.
  // `conflicts`/`changed` escape via closure; on conflict or no-op we
  // return `current` unchanged (an idempotent replace of the value we
  // hold the lock on — never a re-union).
  let conflicts: ApplyConflict[] = [];
  let changed = false;
  try {
    await updateGatewayCatalog("embersynth", (current) => {
      const result = applyCompositeEntries({
        kind: "embersynth",
        compositeName: composite.compositeName,
        derived,
        current,
      });
      conflicts = result.conflicts;
      changed = result.changed;
      if (result.conflicts.length > 0 || !result.changed) return current;
      return result.next;
    });
  } catch (err) {
    return {
      ok: false,
      result: failure(
        opts,
        "EmbersynthCatalogWriteFailed",
        `could not write embersynth.yaml: ${(err as Error).message}`,
        now,
      ),
    };
  }

  if (conflicts.length > 0) {
    return { ok: false, result: embersynthConflictResult(opts, conflicts, now) };
  }
  return { ok: true, changed };
}

function resolveEmbersynthSynthetic(
  opts: GatewayApplyOptions,
  now: string,
): { ok: false; result: ApplyResult } | { ok: true; synthetic: string } {
  const target = opts.manifest.spec.target.value.trim();
  if (!target) {
    return {
      ok: false,
      result: failure(
        opts,
        "EmbersynthTargetMalformed",
        `embersynth gateway manifests require spec.target.value to name a synthetic model`,
        now,
      ),
    };
  }
  const synthetic = target.startsWith("fusion-") ? target : `fusion-${target}`;

  // Best-effort host-side validation. When `embersynth.yaml` lives
  // on the operator's host (from `llamactl embersynth init`), we
  // cross-check the requested synthetic before calling the gateway
  // so typos surface with a clear error. When the config lives
  // only inside the embersynth pod (ConfigMap mount pattern —
  // file absent on host), skip the host check and defer to
  // embersynth's /config/reload, which authoritatively answers
  // whether the synthetic exists.
  let cfg;
  try {
    cfg = loadEmbersynthConfig(defaultEmbersynthConfigPath());
  } catch (err) {
    return {
      ok: false,
      result: failure(
        opts,
        "EmbersynthConfigUnreadable",
        `failed to read embersynth.yaml: ${(err as Error).message}`,
        now,
      ),
    };
  }
  if (!cfg) {
    opts.onEvent?.({
      type: "gateway-pending",
      message: `${opts.manifest.metadata.name}: host-side embersynth.yaml absent — deferring synthetic-model validation to embersynth /config/reload`,
    });
  } else if (!(synthetic in cfg.syntheticModels)) {
    return {
      ok: false,
      result: pending(
        opts,
        "EmbersynthSyntheticMissing",
        `synthetic model '${synthetic}' not defined in embersynth.yaml; run \`llamactl embersynth sync\` or edit syntheticModels`,
        now,
      ),
    };
  }

  return { ok: true, synthetic };
}

async function performEmbersynthReload(
  opts: GatewayApplyOptions,
  baseUrl: string,
  synthetic: string,
  token: string,
  now: string,
): Promise<ApplyResult> {
  const reloadUrl = normalizeBaseUrl(baseUrl) + "/config/reload";

  try {
    const res = await fetch(reloadUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "llamactl-workload",
        name: opts.manifest.metadata.name,
        syntheticModel: synthetic,
      }),
    });
    if (!res.ok) {
      const body = await readReloadErrorPreview(res);
      return failure(
        opts,
        "EmbersynthReloadFailed",
        `POST ${reloadUrl} returned ${String(res.status)}${body ? `: ${body}` : ""}`,
        now,
      );
    }
    await releaseReloadReply(res);
  } catch (err) {
    return failure(
      opts,
      "EmbersynthReloadUnreachable",
      `POST ${reloadUrl} failed: ${(err as Error).message}`,
      now,
    );
  }

  const endpoint = `${normalizeBaseUrl(baseUrl)}/v1/chat/completions`;
  opts.onEvent?.({
    type: "gateway-pending",
    message: `${opts.manifest.metadata.name}: embersynth reloaded — '${synthetic}' routable at ${endpoint}`,
  });
  return {
    action: "started",
    statusSection: {
      phase: "Running",
      serverPid: null,
      endpoint,
      lastTransitionTime: now,
      conditions: [
        {
          type: "Applied",
          status: "True",
          reason: "EmbersynthReloaded",
          message: `embersynth reloaded; synthetic model '${synthetic}' is routable`,
          lastTransitionTime: now,
        },
      ],
    },
  };
}

export const embersynthHandler: GatewayHandler = {
  kind: "embersynth",
  canHandle(node: ClusterNode): boolean {
    return resolveNodeKind(node) === "gateway" && node.cloud?.provider === "embersynth";
  },
  async apply(opts: GatewayApplyOptions): Promise<ApplyResult> {
    const now = new Date().toISOString();

    const catalogResult = await resolveEmbersynthCatalog(opts, now);
    if (!catalogResult.ok) return catalogResult.result;

    const syntheticResult = resolveEmbersynthSynthetic(opts, now);
    if (!syntheticResult.ok) return syntheticResult.result;

    const baseUrl = opts.node.cloud?.baseUrl;
    if (!baseUrl) {
      return failure(
        opts,
        "EmbersynthBaseUrlMissing",
        `gateway node '${opts.node.name}' has no cloud.baseUrl — edit kubeconfig`,
        now,
      );
    }

    let token: string;
    try {
      const kube = loadConfig();
      const ctx = currentContext(kube);
      const user = kube.users.find((u) => u.name === ctx.user);
      if (!user) throw new Error(`current user '${ctx.user}' not in kubeconfig`);
      token = resolveToken(user);
    } catch (err) {
      return failure(
        opts,
        "EmbersynthTokenUnresolved",
        `could not resolve bearer token for embersynth reload: ${(err as Error).message}`,
        now,
      );
    }

    if (!opts.composite || catalogResult.changed) {
      return await performEmbersynthReload(opts, baseUrl, syntheticResult.synthetic, token, now);
    }

    const endpoint = `${normalizeBaseUrl(baseUrl)}/v1/chat/completions`;
    opts.onEvent?.({
      type: "gateway-pending",
      message: `${opts.manifest.metadata.name}: embersynth reloaded — '${syntheticResult.synthetic}' routable at ${endpoint}`,
    });
    return {
      action: "started",
      statusSection: {
        phase: "Running",
        serverPid: null,
        endpoint,
        lastTransitionTime: now,
        conditions: [
          {
            type: "Applied",
            status: "True",
            reason: "EmbersynthReloaded",
            message: `embersynth reloaded; synthetic model '${syntheticResult.synthetic}' is routable`,
            lastTransitionTime: now,
          },
        ],
      },
    };
  },
};

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/v1\/?$/, "").replace(/\/$/, "");
}

function pending(
  opts: GatewayApplyOptions,
  reason: string,
  message: string,
  now: string,
): ApplyResult {
  opts.onEvent?.({
    type: "gateway-pending",
    message: `${opts.manifest.metadata.name}: ${message}`,
  });
  return {
    action: "pending",
    statusSection: {
      phase: "Pending",
      serverPid: null,
      endpoint: null,
      lastTransitionTime: now,
      conditions: [
        {
          type: "Applied",
          status: "False",
          reason,
          message,
          lastTransitionTime: now,
        },
      ],
    },
  };
}

function failure(
  opts: GatewayApplyOptions,
  reason: string,
  message: string,
  now: string,
): ApplyResult {
  opts.onEvent?.({
    type: "gateway-pending",
    message: `${opts.manifest.metadata.name}: ${message}`,
  });
  return {
    action: "pending",
    statusSection: {
      phase: "Failed",
      serverPid: null,
      endpoint: null,
      lastTransitionTime: now,
      conditions: [
        {
          type: "Applied",
          status: "False",
          reason,
          message,
          lastTransitionTime: now,
        },
      ],
    },
  };
}
