import {
  type AcquireRequest,
  AcquireRequestSchema,
  type AcquireResponse,
  AcquireResponseSchema,
  isOfferedKind,
  type SandboxClientClaimsV1,
  type SandboxExecClaimsV1,
  SandboxExecClaimsV1Schema,
  SandboxOfferSchema,
} from "@cell/contract";

import type { AdmissionCatalogue } from "../admission-catalogue.js";
import type { AdmissionService } from "../admission-service.js";
import type { StoredLease } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { ControlPlane, ControlPlaneDependencies, ControlResult } from "./types.js";

import { mintExecToken } from "../credentials.js";
import { retryBusy } from "../lease-transactions.js";
import { type ControlAuth, forbidden, internalError, reply } from "./auth.js";
import { type Lifecycle, renderLease } from "./leases.js";

const probeLease = "0".repeat(32);
const probeWorkspace = "0".repeat(64);
const capS = 900;

export type ExecIssuer = {
  mint(lease: StoredLease, now: number): { execToken: string; verbs: SandboxExecClaimsV1["verbs"] };
};

export function createExecIssuer(
  deps: ControlPlaneDependencies,
  catalogue: AdmissionCatalogue,
): ExecIssuer {
  SandboxOfferSchema.shape.node.parse(deps.node);
  if (deps.execTokenKey.byteLength < 32)
    throw new TypeError("Exec token key must contain at least 32 bytes");
  const key = new Uint8Array(deps.execTokenKey);
  const clients = new Set(
    deps.controlKeys
      .filter(({ nodes }) => nodes.includes(deps.node))
      .flatMap(({ clients }) => clients),
  );
  for (const entry of catalogue.classes) {
    // §3.1: "The service and brokered rows are reserved and must not be offered in v1."
    if (!isOfferedKind(entry.kind) || entry.network.runtime !== "none") continue;
    for (const client of clients) {
      SandboxExecClaimsV1Schema.parse({
        v: 1,
        aud: "cell:sandbox-exec",
        node: deps.node,
        leaseId: probeLease,
        client,
        kind: entry.kind,
        class: entry.id,
        workspaceKey: probeWorkspace,
        verbs: deps.execVerbs(entry.kind, entry.id, client),
        iat: 0,
        exp: 1,
      });
    }
  }

  function mint(
    lease: StoredLease,
    now: number,
  ): {
    execToken: string;
    verbs: SandboxExecClaimsV1["verbs"];
  } {
    const { grant } = lease;
    if (grant === null) throw new Error("No stored lease grant");
    // §3.5: "The node sets iat to issuance time and exp to min(expiresAt, iat + 900)".
    const claims = SandboxExecClaimsV1Schema.parse({
      v: 1,
      aud: "cell:sandbox-exec",
      node: deps.node,
      leaseId: lease.id,
      client: lease.client,
      kind: lease.kind,
      class: lease.class,
      workspaceKey: grant.workspaceKey,
      verbs: grant.execVerbs ?? deps.execVerbs(lease.kind, lease.class, lease.client),
      iat: now,
      exp: Math.min(lease.expiresAtS, now + capS),
    });
    return {
      execToken: mintExecToken({ key, claims, leaseExpiresAt: lease.expiresAtS }),
      verbs: claims.verbs,
    };
  }

  return { mint };
}

type AcquireContext = {
  deps: ControlPlaneDependencies;
  store: LeaseStore;
  lifecycle: Lifecycle;
  admission: Pick<AdmissionService, "acquire">;
  issuer: ExecIssuer;
  now: () => number;
  notify: () => void;
};

async function rollbackGrant(context: AcquireContext, { id, client }: StoredLease): Promise<void> {
  let released;
  try {
    released = retryBusy(() => context.store.release(id, client));
  } catch {
    const { deps } = context;
    try {
      const diagnostic = { kind: "acquire-rollback-failed", leaseId: id } as const;
      if (deps.onDiagnostic === undefined) console.warn(diagnostic);
      else deps.onDiagnostic(diagnostic);
    } catch {
      // A diagnostic sink must not prevent termination.
    }
    // Keep the slot occupied until a later sweep can commit the release and confirm cleanup.
    await Promise.resolve()
      .then(() => deps.units.terminate(id, "released"))
      .catch(() => undefined);
    return;
  }
  await context.lifecycle.transitions(released.transitions);
}

async function finishGrant(
  context: AcquireContext,
  stored: StoredLease,
): Promise<ControlResult<AcquireResponse>> {
  const { deps, lifecycle, store, issuer, now } = context;
  try {
    const initial = renderLease(deps.node, stored);
    if (initial === undefined || stored.admission === undefined) {
      throw new Error("No stored lease placement");
    }
    const started = await lifecycle.start({
      ...initial,
      pool: stored.pool,
      slot: stored.slot,
      effectivePriority: stored.admission.effectivePriority,
    });
    if (!started.ok) throw new Error("Unit did not start");
    const current = store.lookupLease(stored.id);
    const lease = current?.state === "active" ? renderLease(deps.node, current) : undefined;
    if (current === null || lease === undefined) throw new Error("Lease ended during start");
    const { execToken, verbs } = issuer.mint(current, now());
    const { leaseId, node, expiresAt, kind, class: classId, flavour, workspaceKey, limits } = lease;
    const data = AcquireResponseSchema.parse({
      ok: true,
      leaseId,
      node,
      expiresAt,
      kind,
      class: classId,
      flavour,
      workspaceKey,
      limits,
      execToken,
      ssh: deps.sshEndpoint(flavour),
    });
    if (current.grant?.execVerbs === undefined)
      retryBusy(() => {
        store.bindExecVerbs(leaseId, verbs);
      });
    return reply(data);
  } catch {
    // §3.3: "Release, expiry and preemption kill all lease processes".
    await rollbackGrant(context, stored);
    return internalError();
  } finally {
    lifecycle.finished(stored.id);
  }
}

export function acquireHandler(
  auth: ControlAuth,
  context: AcquireContext,
): ControlPlane["acquire"] {
  return auth.client(
    "sandbox.acquire",
    AcquireRequestSchema,
    async (input: AcquireRequest, claims: SandboxClientClaimsV1) => {
      // §3.2: "`acquire.client` and an explicit `list.client` must equal the authenticated client".
      if (input.client !== claims.client) return forbidden();
      const result = await context.admission.acquire(input);
      if ("reason" in result) {
        context.store.recordRefusal(input.client, result.reason);
        context.notify();
        return reply(
          AcquireResponseSchema.parse({ ok: false, reason: result.reason, detail: result.reason }),
        );
      }
      return result.kind === "granted" ? await finishGrant(context, result.lease) : internalError();
    },
  );
}
