import type { RequestHeader, SandboxExecClaimsV1 } from "@cell/contract";

import type { DataPlaneLease, HandleDataPlaneInput } from "./types.js";

import { type ExecLeaseBinding, verifyExecToken } from "../credentials.js";
import {
  exceedsCurrentLimits,
  type ParsedArgs,
  validateArguments,
  validateBody,
} from "./arguments.js";
import { reserveSyncBody } from "./body-budget.js";
import { applyPolicy, idleNeutralVerbs, isImplemented, workspacePolicy } from "./policy.js";
import { errors, failure, type Outcome, ReplyPipe } from "./result.js";
import { readHeader, RequestPipe } from "./wire.js";

type Authorized = {
  lease: DataPlaneLease;
  binding: ExecLeaseBinding;
  claims: SandboxExecClaimsV1;
};

function authorize(
  { clientId, deps }: HandleDataPlaneInput,
  header: RequestHeader,
  lookup = (id: string): DataPlaneLease | undefined => deps.leaseStore.lookup(id),
): Authorized | "lease_invalid" | "preempted" | "grant" {
  const bound: { value?: Omit<Authorized, "claims"> } = {};
  const verified = verifyExecToken({
    token: header.execToken,
    key: deps.execTokenKey,
    now: deps.now(),
    verb: header.verb,
    resolveLeaseBinding(claims) {
      if (claims.node !== deps.node || claims.client !== clientId) return undefined;
      const lease = lookup(claims.leaseId);
      if (lease === undefined) return undefined;
      const binding = {
        ...lease,
        authenticatedClient: clientId,
        // The grant is consulted after binding, lease state and verb grants.
        get maintenanceGranted(): boolean {
          return deps.hasMaintenanceGrant(clientId);
        },
      };
      bound.value = { lease, binding };
      return binding;
    },
  });
  if (!verified.ok) return verified.code === "reject" ? "grant" : verified.code;
  return bound.value === undefined ? "lease_invalid" : { ...bound.value, claims: verified.claims };
}

async function operate(
  input: HandleDataPlaneInput,
  header: RequestHeader,
  args: ParsedArgs,
  auth: Authorized,
  output: ReplyPipe,
): Promise<Outcome> {
  const { deps, clientId } = input;
  const idleNeutral = (args.verb === "version" ? "hello" : args.verb) in idleNeutralVerbs;
  const { exclusive, requiresReady } = workspacePolicy[args.verb];
  const invocation =
    args.verb === "exec" || args.verb === "run" ? { execId: args.args.execId } : {};
  const refreshed: { auth?: Authorized } = {};
  const activity = deps.leaseStore.begin(
    {
      leaseId: auth.lease.id,
      clientId,
      exclusive,
      requiresReadyWorkspace: requiresReady,
      ...(idleNeutral ? { idleNeutral: true } : {}),
      ...invocation,
    },
    (current) => {
      const checked = authorize(input, header, () => current);
      if (typeof checked === "string") return checked;
      if (!isImplemented(header.verb, checked.lease)) return "implementation";
      if (exceedsCurrentLimits(args, checked.lease)) return "quota";
      refreshed.auth = checked;
      return undefined;
    },
  );
  if (!activity.ok) return failure(errors[activity.code]);

  let result: Outcome = failure(errors.operation);
  try {
    if (!activity.signal.aborted && refreshed.auth !== undefined) {
      result = await applyPolicy({
        args,
        context: { lease: refreshed.auth.lease, signal: activity.signal },
        signedVerbs: refreshed.auth.claims.verbs,
        binding: refreshed.auth.binding,
        handlers: deps.handlers,
        output,
      });
    }
  } catch {
    result = failure(errors.operation);
  }
  const terminated = activity.finish(!idleNeutral && result.ok && !activity.signal.aborted);
  if (terminated !== undefined) return failure(errors[terminated]);
  return activity.signal.aborted ? failure(errors.lease_invalid) : result;
}

async function dispatch(
  input: HandleDataPlaneInput,
  pipe: RequestPipe,
  output: ReplyPipe,
): Promise<Outcome> {
  const parsed = await readHeader(pipe, input.originalCommand);
  if (parsed === undefined) return failure(errors.header);
  const auth = authorize(input, parsed.header);
  if (typeof auth === "string") return failure(errors[auth]);
  if (!isImplemented(parsed.header.verb, auth.lease)) return failure(errors.implementation);
  const args = validateArguments(parsed.json, parsed.header, auth.lease);
  if (typeof args === "string") return failure(errors[args]);
  const release =
    args.verb === "sync-apply"
      ? reserveSyncBody(
          auth.lease.id,
          input.clientId,
          args.args.bytes,
          input.deps.bodyBudgetBytes,
          input.deps.bodyBudgetPerClientBytes,
        )
      : undefined;
  if (args.verb === "sync-apply" && release === undefined) return failure(errors.bodyBudget);
  try {
    const validated = await validateBody(pipe, args, auth.lease);
    if (typeof validated === "string") return failure(errors[validated]);
    return await operate(input, parsed.header, validated, auth, output);
  } finally {
    release?.();
  }
}

export async function handleDataPlane(input: HandleDataPlaneInput): Promise<number> {
  const output = new ReplyPipe(input);
  const pipe = new RequestPipe(
    input.stdin,
    input.deps.readDeadlineMs,
    input.deps.bodyMinBytesPerSecond,
    input.deps.bodyRateGraceMs,
  );
  let outcome: Outcome;
  try {
    outcome = await dispatch(input, pipe, output);
  } catch {
    outcome = failure(errors.operation);
  } finally {
    pipe.close();
  }
  return output.finish(outcome);
}
