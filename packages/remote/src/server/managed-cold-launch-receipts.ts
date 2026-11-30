import type { resolveEnv } from "@llamactl/core/env";

import { formatHostForUrl } from "@llamactl/core/engines";
import { findTcpListenerAddresses } from "@llamactl/core/probe";
import { workloadRuntimeDir } from "@llamactl/core/workloadRuntime";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";

import type { LocalModelRunResidentProof } from "../residency/local-modelrun-cold-owner.js";

import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "../safe-fs.js";

type ResidentProof = Readonly<LocalModelRunResidentProof>;
export type ReadColdResidentGeneration = (
  workload: string,
  specDigest: string,
) => Pick<ResidentProof, "pid" | "runtimeGeneration"> | undefined;

const ReceiptSchema = z.strictObject({
  version: z.literal(1),
  ownerNodeId: z.string(),
  workload: z.string(),
  effectiveSpecDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  artifactRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  policyRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  contextTokens: z.number().int().positive(),
  endpoint: z.strictObject({
    host: z.enum(["127.0.0.1", "::1"]),
    port: z.number().int().min(1).max(65535),
  }),
  pid: z.number().int().positive(),
  runtimeGeneration: z.string().regex(/^[0-9a-f]{64}$/u),
});

function readReceipt(path: string): string | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      return stat.isFile() ? readFileSync(fd, "utf8") : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function persistReceipt(path: string, body: string): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const directory = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    writeFileSync(tmp, body, { flag: "wx", mode: 0o600, flush: true });
    renameSync(tmp, path);
    fsyncSync(directory);
  } finally {
    closeSync(directory);
    rmSync(tmp, { force: true });
  }
}

export function coldLaunchReceiptPath(
  resolved: ReturnType<typeof resolveEnv>,
  workload: string,
): string {
  return join(workloadRuntimeDir(resolved, { name: workload }), "cold-launch-receipt.json");
}

export async function openColdLaunchReceipts(
  resolved: ReturnType<typeof resolveEnv>,
  ownerNodeId: string,
  workloads: Iterable<string>,
  readGeneration: ReadColdResidentGeneration,
): Promise<{
  readResident: (workload: string) => ResidentProof | undefined;
  prepareLaunchReceipt: (
    workload: string,
    proof: Readonly<Omit<ResidentProof, "runtimeGeneration">>,
  ) => (() => Promise<string | undefined>) | undefined;
}> {
  const verified = new Map<string, { proof: ResidentProof; body: string }>();
  const pathOf = (workload: string): string => coldLaunchReceiptPath(resolved, workload);
  const current = (workload: string, proof: ResidentProof): boolean => {
    const generation = readGeneration(workload, proof.effectiveSpecDigest);
    return (
      generation?.pid === proof.pid && generation.runtimeGeneration === proof.runtimeGeneration
    );
  };
  async function listenerMatches(workload: string, proof: ResidentProof): Promise<boolean> {
    if (!current(workload, proof)) return false;
    const { host, port } = proof.endpoint;
    const listeners = await findTcpListenerAddresses(port, proof.pid);
    return (
      listeners?.includes(`${formatHostForUrl(host)}:${String(port)}`) === true &&
      current(workload, proof)
    );
  }

  for (const workload of workloads) {
    const body = readReceipt(pathOf(workload));
    if (body === undefined) continue;
    try {
      const proof = ReceiptSchema.parse(JSON.parse(body));
      if (
        proof.ownerNodeId === ownerNodeId &&
        proof.workload === workload &&
        (await listenerMatches(workload, proof))
      ) {
        verified.set(workload, { proof, body });
      }
    } catch {
      // An unreadable receipt supplies no launch proof for this workload.
    }
  }

  return {
    readResident(workload): ResidentProof | undefined {
      const receipt = verified.get(workload);
      return receipt !== undefined &&
        readReceipt(pathOf(workload)) === receipt.body &&
        current(workload, receipt.proof)
        ? receipt.proof
        : undefined;
    },
    prepareLaunchReceipt(workload, proof): (() => Promise<string | undefined>) | undefined {
      // This callback runs at publication, before the exact launch can settle.
      const generation = readGeneration(workload, proof.effectiveSpecDigest);
      if (generation?.pid !== proof.pid) return undefined;
      const ready = { ...proof, runtimeGeneration: generation.runtimeGeneration };
      return async (): Promise<string | undefined> => {
        if (!(await listenerMatches(workload, ready)) || !current(workload, ready))
          return undefined;
        const body = JSON.stringify({ version: 1, ownerNodeId, workload, ...ready }) + "\n";
        persistReceipt(pathOf(workload), body);
        verified.set(workload, { proof: ready, body });
        return ready.runtimeGeneration;
      };
    },
  };
}
