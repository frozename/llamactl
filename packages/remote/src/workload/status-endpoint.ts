// The endpoint a ModelRun's serverStatus probe targets when the agent holds no
// trusted state file: the manifest's spec.endpoint, else the node default.

import type { server } from "@llamactl/core";

import { omitUndefined } from "@llamactl/core/object";

import type { ModelRunEndpoint } from "./schema.js";

import { loadWorkloadByName } from "./store.js";

export function serverEndpointOverride(
  endpoint: ModelRunEndpoint | undefined,
): server.ServerEndpointOverride | undefined {
  if (endpoint === undefined) return undefined;
  return omitUndefined({ host: endpoint.host, port: endpoint.port });
}

/** serverStatus input that omits `endpoint` when the manifest sets none, so an
 *  older agent sees the same input it always did. */
export function serverStatusQueryInput(
  workload: string,
  endpoint: ModelRunEndpoint | undefined,
): { workload: string; endpoint?: server.ServerEndpointOverride } {
  const override = serverEndpointOverride(endpoint);
  return override === undefined ? { workload } : { workload, endpoint: override };
}

/** The endpoint of the ModelRun stored under `workload` on this machine, or
 *  undefined when no readable ModelRun manifest is stored there. */
export function storedServerEndpoint(workload: string): server.ServerEndpointOverride | undefined {
  try {
    return serverEndpointOverride(loadWorkloadByName(workload).spec.endpoint);
  } catch {
    return undefined;
  }
}
