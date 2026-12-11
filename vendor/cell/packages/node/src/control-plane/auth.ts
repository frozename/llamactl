import type { SandboxClientClaimsV1 } from "@cell/contract";

import type {
  ControlError,
  ControlPlaneDependencies,
  ControlRequest,
  ControlResult,
} from "./types.js";

import { verifyControlCredential } from "../credentials.js";

type Rejected = Extract<ControlResult<never>, { ok: false }>;
export function reply<T>(data: T): ControlResult<T> {
  return { ok: true, data };
}

function reject(code: ControlError["code"], message: string): Rejected {
  return { ok: false, error: { code, message } };
}

// §3.2: "Missing credentials or bad signature, claims, time, audience, issuer or node yield
// tRPC `UNAUTHORIZED` with the fixed message `Unauthorized`."
const unauthorized = (): Rejected => reject("UNAUTHORIZED", "Unauthorized");
export const forbidden = (): Rejected => reject("FORBIDDEN", "Forbidden");
export const badRequest = (): Rejected => reject("BAD_REQUEST", "Bad request");
// §4.7: "Nodes must not use `NOT_FOUND` for an application-level absence in a supported procedure."
export const internalError = (): Rejected => reject("INTERNAL_SERVER_ERROR", "Internal error");

type InputSchema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
};

export type ControlAuth = {
  client<R extends ControlRequest, T, U>(
    procedure: SandboxClientClaimsV1["verbs"][number],
    schema: InputSchema<T>,
    handle: (
      input: T,
      claims: SandboxClientClaimsV1,
      request: R,
    ) => ControlResult<U> | Promise<ControlResult<U>>,
  ): (request: R) => Promise<ControlResult<U>>;
  operator<T, U>(
    schema: InputSchema<T>,
    handle: (input: T) => ControlResult<U>,
  ): (request: ControlRequest) => Promise<ControlResult<U>>;
};

export function createAuth(deps: ControlPlaneDependencies, now: () => number): ControlAuth {
  async function verify(bearer: string | undefined): Promise<SandboxClientClaimsV1 | undefined> {
    if (bearer === undefined || bearer.length === 0) return undefined;
    try {
      const decoded = deps.decodeCredential(bearer);
      if (decoded === undefined) return undefined;
      const verified = await verifyControlCredential({
        ...decoded,
        credential: bearer,
        localNode: deps.node,
        now: now(),
        keys: deps.controlKeys,
        verifier: deps.verifier,
      });
      // A verifier can finish after the signed expiry even if the call started before it.
      if (verified.ok && now() < verified.claims.exp) return verified.claims;
    } catch {
      return undefined;
    }
    return undefined;
  }

  const client: ControlAuth["client"] = (procedure, schema, handle) => {
    return async (request) => {
      try {
        const claims = await verify(request.bearer);
        if (claims === undefined) return unauthorized();
        // §3.2: "A valid credential missing the procedure's grant yields `FORBIDDEN`."
        if (!claims.verbs.includes(procedure)) return forbidden();
        // §3.3: "Malformed arguments return tRPC BAD_REQUEST."
        const parsed = schema.safeParse(request.input);
        if (!parsed.success) return badRequest();
        return await handle(parsed.data, claims, request);
      } catch {
        return internalError();
      }
    };
  };

  const operator: ControlAuth["operator"] = (schema, handle) => {
    return async ({ bearer, input }) => {
      try {
        // §3: "Only the operator bearer can call `sandbox.drain`, and the operator bearer is never used by clients."
        if (bearer === undefined || bearer.length === 0) return unauthorized();
        if (!(await deps.isOperator(bearer))) {
          return (await verify(bearer)) === undefined ? unauthorized() : forbidden();
        }
        const parsed = schema.safeParse(input);
        return parsed.success ? handle(parsed.data) : badRequest();
      } catch {
        return internalError();
      }
    };
  };

  return { client, operator };
}
