import type { IsolationBackend } from "@cell/executor";

import type { LinuxBackendConfiguration } from "./linux/index.js";

import { darwinBackends } from "./darwin/index.js";
import { linuxBackends } from "./linux/index.js";

export {
  type CommandRequest,
  type CommandResult,
  type CreateUnitArgs,
  type DependencyFetcher,
  type DependencyFetchOutcome,
  type DependencyFetchRequest,
  type LinuxBackendConfiguration,
  type LinuxBackendOptions,
  type LinuxBackendProbe,
  type LinuxHelperEntry,
  type SpawnInArgs,
  type StorageIsolation,
  type StorageLimitStatus,
  type StorageProber,
  type StreamCommandRequest,
  type StreamingCommandResult,
} from "./linux/index.js";

/** The backends a host of this platform can offer. Unknown platforms offer none. */
export function backendsForPlatform(
  platform: string,
  linuxOptions: LinuxBackendConfiguration,
): readonly IsolationBackend[] {
  switch (platform) {
    case "darwin": {
      return darwinBackends();
    }
    case "linux": {
      return linuxBackends(linuxOptions);
    }
    default: {
      return [];
    }
  }
}

export function hostBackends(linuxOptions: LinuxBackendConfiguration): readonly IsolationBackend[] {
  return backendsForPlatform(process.platform, linuxOptions);
}
