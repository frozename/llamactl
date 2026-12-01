import type { ModelHostState } from "@llamactl/core/engines/state";
import type { ModelHostReadiness } from "@llamactl/core/engines/types";

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { ModelHostManifest } from "../workload/modelhost-schema.js";
import type { createNativeOmlxOwner, OmlxOwnerRegistration } from "./omlx-native-owner.js";

import { createOmlxNativeClient, type OmlxNativeBinding } from "../residency/engine-client.js";
import {
  createOmlxOwnerFetch,
  verifyOmlxOwnerAuthentication,
} from "../residency/omlx-owner-http.js";
import {
  type ConnectOmlxOwnerSocket,
  connectOmlxOwnerSocket,
} from "../residency/omlx-owner-socket.js";
import {
  omlxOwnerBase,
  prepareOmlxCacheLaunch,
  readOmlxOwnerLaunchInputs,
  readOmlxOwnerSigningDigest,
} from "./omlx-cache-launch.js";
import { prepareOmlxCheckpointReclaim, prepareOmlxPrefixReclaim } from "./omlx-checkpoint-cache.js";
import { recoverOmlxOwnerCredential } from "./omlx-owner-credential.js";
import {
  omlxOwnerLaunchProof,
  type OmlxOwnerLaunchReceipt,
  readOmlxOwnerLaunchReceipt,
} from "./omlx-owner-launch-receipt.js";

interface Candidate {
  manifest: ModelHostManifest;
  owner: ReturnType<typeof createNativeOmlxOwner>;
  state: ModelHostState;
  command: { binary: string; args: readonly string[] };
  env: NodeJS.ProcessEnv;
  specHash: string;
  readiness: ModelHostReadiness;
  modelAliases: readonly string[];
  effectiveSpecDigest: string;
  readState(): ModelHostState | null;
  readPid(): number | undefined;
  readDesiredSpecDigest(): string;
  verifyListener(signal: AbortSignal): Promise<boolean>;
}

export function ownerModelHostStateDigest(state: ModelHostState): string {
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

function receiptMatches(candidate: Candidate, receipt: OmlxOwnerLaunchReceipt): boolean {
  const { manifest, modelAliases, readiness, state, specHash, effectiveSpecDigest } = candidate;
  return (
    state.engine === "omlx" &&
    state.specHash === specHash &&
    state.host === manifest.spec.endpoint.host &&
    state.port === manifest.spec.endpoint.port &&
    state.scopeUnit === undefined &&
    isDeepStrictEqual(state.readiness, readiness) &&
    isDeepStrictEqual(state.modelAliases, modelAliases) &&
    receipt.runtime.workload === manifest.metadata.name &&
    receipt.runtime.pid === state.pid &&
    receipt.runtime.specDigest === effectiveSpecDigest &&
    receipt.state === ownerModelHostStateDigest(state)
  );
}

function currentBinding(
  candidate: Candidate,
  base: string,
  receipt: OmlxOwnerLaunchReceipt,
  entering: boolean,
): boolean {
  try {
    return (
      candidate.owner.confirmsReceipt(receipt, entering) &&
      candidate.readPid() === candidate.state.pid &&
      isDeepStrictEqual(candidate.readState(), candidate.state) &&
      isDeepStrictEqual(readOmlxOwnerLaunchReceipt(base), receipt) &&
      readOmlxOwnerSigningDigest(base) === receipt.signing &&
      candidate.readDesiredSpecDigest() === receipt.runtime.specDigest
    );
  } catch {
    return false;
  }
}

async function verifyAttachedEngine(
  binding: OmlxNativeBinding,
  apiKey: string,
  readiness: ModelHostReadiness,
  connect: ConnectOmlxOwnerSocket,
  signal: AbortSignal,
): Promise<boolean> {
  const { endpoint, modelId } = binding;
  if (!(await verifyOmlxOwnerAuthentication({ endpoint, apiKey, modelId, signal, connect })))
    return false;
  const native = createOmlxNativeClient({
    endpoint,
    binding,
    hostedRel: modelId,
    apiKey,
    readiness,
    activityObservable: true,
    fetch: createOmlxOwnerFetch(endpoint, { connect }),
  });
  const status = await native.status(signal);
  return status.state === "ready" && status.modelId === modelId && !signal.aborted;
}

async function prepareCacheReclaim(
  manifest: ModelHostManifest,
  inputs: ReturnType<typeof readOmlxOwnerLaunchInputs>,
  prefixCache: string | undefined,
  current: () => boolean,
): Promise<Pick<OmlxOwnerRegistration, "reclaimCheckpointCache" | "reclaimPrefixCacheOnStop">> {
  const workload = manifest.metadata.name;
  const checkpoint =
    manifest.spec.omlxReclaimCheckpointCache === true
      ? await prepareOmlxCheckpointReclaim(workload, inputs.checkpointFiles)
      : undefined;
  const prefix =
    manifest.spec.omlxReclaimPrefixCacheOnStop === true && prefixCache !== undefined
      ? await prepareOmlxPrefixReclaim(workload, prefixCache)
      : undefined;
  return {
    ...(checkpoint === undefined
      ? {}
      : {
          reclaimCheckpointCache: (): void => {
            checkpoint("resume", () => current() && inputs.verify());
          },
        }),
    ...(prefix === undefined ? {} : { reclaimPrefixCacheOnStop: prefix }),
  };
}

export async function verifyOmlxOwnerReattachment(
  candidate: Candidate,
): Promise<OmlxOwnerRegistration | undefined> {
  const { manifest, state, command, env, readiness } = candidate;
  const { endpoint, omlxCacheEpoch, hostedModels, omlxReclaimCheckpointCache } = manifest.spec;
  const hosted = hostedModels[0];
  if (omlxCacheEpoch === undefined || hosted === undefined) return undefined;
  const base = omlxOwnerBase(command.args);
  const receipt = readOmlxOwnerLaunchReceipt(base);
  if (receipt === undefined || !receiptMatches(candidate, receipt)) return undefined;
  const entering = (): boolean => currentBinding(candidate, base, receipt, true);
  const current = (): boolean => currentBinding(candidate, base, receipt, false);
  if (!entering() || !(await candidate.verifyListener(AbortSignal.timeout(2000)))) return undefined;
  const apiKey = await recoverOmlxOwnerCredential(state.pid, receipt.credential, entering);
  const { proof, ...expected } = receipt;
  if (apiKey === undefined || omlxOwnerLaunchProof(expected, apiKey) !== proof) return undefined;

  // Read the installed build evidence without executing the incumbent's launcher.
  const launch = prepareOmlxCacheLaunch(command, env, hosted.rel, omlxCacheEpoch, receipt.build);
  if (launch.slotSavePath !== state.slotSavePath) return undefined;
  const inputs = readOmlxOwnerLaunchInputs(launch, hosted.rel, omlxReclaimCheckpointCache);
  if (inputs.digest() !== receipt.launch || !entering()) return undefined;
  const binding: OmlxNativeBinding = {
    endpoint,
    modelId: inputs.modelId,
    modelPath: inputs.modelPath,
    artifactRevision: inputs.artifactRevision,
    runtimeGeneration: receipt.runtime.birthId,
    stillCurrent: current,
  };
  const signal = AbortSignal.timeout(5000);
  const connectForProof = connectOmlxOwnerSocket(endpoint, state.pid, entering);
  if (
    !(await verifyAttachedEngine(binding, apiKey, readiness, connectForProof, signal)) ||
    !entering() ||
    !inputs.verify()
  )
    return undefined;
  const reclaim = await prepareCacheReclaim(manifest, inputs, launch.prefixCachePath, current);
  return entering()
    ? {
        apiKey,
        binding,
        connect: connectOmlxOwnerSocket(endpoint, state.pid, current),
        readiness,
        runtime: receipt.runtime,
        specHash: candidate.specHash,
        verifyLaunchInputs: () => inputs.digest() === receipt.launch,
        current,
        ...reclaim,
      }
    : undefined;
}
