import type { SandboxServiceOptions } from "./service.js";

type HelperEntry = SandboxServiceOptions["settings"]["helperEntry"];

export interface HelperEntryRuntime {
  main: string;
  execPath: string;
}

export function resolveHelperEntry(
  configured: HelperEntry,
  runtime: HelperEntryRuntime = { main: Bun.main, execPath: process.execPath },
): HelperEntry {
  // The backend pins the executable identity. An in-place update requires an agent restart.
  return (
    configured ??
    (runtime.main.startsWith("/$bunfs/") ? { executable: runtime.execPath } : undefined)
  );
}
