// `sandbox run --lease-record <file>`: the run's lease identity and end state as a file a caller
// reads after exit. stderr carries the child's own output, so the record never goes there; every
// field comes from control-plane replies, never from child output.
import type { ClientGrant, ClientNode, RunClientDependencies } from "@cell/sdk";

import { AcquireResponseSchema } from "@cell/contract";
import { posix } from "node:path";

import { closeSync, constants, lstatSync, openSync, writeFileSync } from "../safe-fs.js";
import { sandboxList } from "./sandbox-query.js";

export type LeaseObservation = {
  client?: string;
  node?: ClientNode;
  grant?: ClientGrant;
  rc?: number | undefined;
};

type Control = RunClientDependencies["control"];

function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Splits a leading `--lease-record <file>` off `run` arguments; undefined is a usage error. */
export function leaseRecordArgs(
  args: readonly string[],
): { args: string[]; path?: string } | undefined {
  if (args[0] !== "--lease-record") return { args: [...args] };
  const path = args[1];
  if (
    path === undefined ||
    !posix.isAbsolute(path) ||
    /[\0\uD800-\uDFFF]/u.test(path) ||
    !absent(path)
  ) {
    return undefined;
  }
  return { args: args.slice(2), path };
}

export function observedControl(control: Control, seen: LeaseObservation): Control {
  return {
    async acquire(request): ReturnType<Control["acquire"]> {
      const reply = await control.acquire(request);
      const parsed = AcquireResponseSchema.safeParse(reply);
      if (parsed.success && parsed.data.ok) seen.grant = parsed.data;
      return reply;
    },
    renew: (request) => control.renew(request),
    async release(request): ReturnType<Control["release"]> {
      seen.rc = request.outcome?.rc;
      await control.release(request);
    },
  };
}

async function finalLease(seen: LeaseObservation): Promise<object | undefined> {
  const { client, node, grant, rc } = seen;
  if (client === undefined || node === undefined || grant === undefined) return undefined;
  const leases = await sandboxList(node, client).catch(() => []);
  const final = leases.find((lease) => lease.leaseId === grant.leaseId);
  if (final === undefined || final.state === "active") return undefined;
  return {
    lease_id: grant.leaseId,
    node: grant.node,
    class: grant.class,
    flavour: grant.flavour,
    expires_at: final.expiresAt,
    outcome: final.state,
    ...(rc === undefined ? {} : { rc }),
  };
}

/** Creates the record exclusively once the lease has ended; an unknown end state writes nothing. */
export async function writeLeaseRecord(path: string, seen: LeaseObservation): Promise<void> {
  const lease = await finalLease(seen);
  if (lease === undefined) return;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  let fd: number;
  try {
    fd = openSync(path, flags, 0o600);
  } catch {
    // A path created since the usage check is not ours to replace; the caller reads unknown.
    return;
  }
  try {
    writeFileSync(fd, JSON.stringify({ v: 1, leases: [lease] }));
  } catch {
    // The exit code table is fixed: a short record is malformed, which the caller reads as unknown.
  } finally {
    closeSync(fd);
  }
}
