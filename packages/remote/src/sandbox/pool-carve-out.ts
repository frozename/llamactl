import type { SandboxSettings } from "@llamactl/core/config/agent-sandbox-config";

// The carve-out and the sandbox service share this one startup read, so a concurrent edit cannot
// split them. Changing the pool requires an agent restart.
export function readStartupSandboxSettings(
  read: (() => SandboxSettings) | undefined,
): SandboxSettings {
  try {
    return read?.() ?? { enabled: false };
  } catch {
    return { enabled: false };
  }
}

export function sandboxPoolCarveOutGiB(settings: SandboxSettings): number | undefined {
  return settings.enabled ? settings.pool.memGiB : undefined;
}
