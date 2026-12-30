// `sandbox run --lease-record <file>`: the run's lease identity and end state as a file a caller
// reads after exit. stderr carries the child's own output, so the record never goes there; every
// field comes from control-plane replies, never from child output.
import type { ClientGrant, ClientNode, RunClientDependencies } from "@cell/sdk";

import { AcquireResponseSchema } from "@cell/contract";
import { posix } from "node:path";

import { closeSync, constants, lstatSync, openSync, statSync, writeFileSync } from "../safe-fs.js";
import { sandboxLease } from "./sandbox-query.js";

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

function directory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function usable(path: string | undefined): path is string {
  return (
    path !== undefined &&
    posix.isAbsolute(path) &&
    !/[\0\uD800-\uDFFF]/u.test(path) &&
    absent(path) &&
    directory(posix.dirname(path))
  );
}

// Every SDK run option before `--` takes one value, so options are read in pairs and a value
// that happens to read `--lease-record` is never mistaken for the option. A second
// `--lease-record` is left for the SDK, which refuses it as usage.
function optionIndex(args: readonly string[]): number | undefined {
  for (let index = 0; index < args.length && args[index] !== "--"; index += 2) {
    if (args[index] === "--lease-record") return index;
  }
  return undefined;
}

/** Splits `--lease-record <file>` off `run` options before `--`; undefined is a usage error. */
export function leaseRecordArgs(
  args: readonly string[],
): { args: string[]; path?: string } | undefined {
  const index = optionIndex(args);
  if (index === undefined) return { args: [...args] };
  const path = args[index + 1];
  if (!usable(path)) return undefined;
  return { args: [...args.slice(0, index), ...args.slice(index + 2)], path };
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
  const final = await sandboxLease(node, client, grant.leaseId).catch(() => undefined);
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
