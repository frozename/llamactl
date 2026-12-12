import type { SandboxSettings } from "@llamactl/core/config/agent-sandbox-config";

// Snapshot the service's startup pool. Changing it requires an agent restart.
export function sandboxPoolCarveOutGiB(
  read: (() => SandboxSettings) | undefined,
): number | undefined {
  try {
    const settings = read?.();
    return settings?.enabled === true ? settings.pool.memGiB : undefined;
  } catch {
    return undefined;
  }
}
