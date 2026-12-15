import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface EnvEntry {
  readonly description: string;
  readonly sensitive: boolean;
}

/**
 * Every CELL_* variable the runtime reads. test/env-inventory.test.ts fails when
 * a CELL_* name appears anywhere in the repository without an entry here.
 */
export const ENV = {
  CELL_REAL_PODMAN: {
    description:
      'Set to "local" to skip the real-Podman test suites on an unprovisioned host. Never opts out on CI.',
    sensitive: false,
  },
  CELL_ROOT: {
    description:
      "Absolute directory holding the node's workspaces, caches and state. Default ~/.cell.",
    sensitive: false,
  },
} as const satisfies Record<`CELL_${string}`, EnvEntry>;

export type EnvName = keyof typeof ENV;

export type EnvSource = Readonly<Record<string, string | undefined>>;

export function readEnv(name: EnvName, source: EnvSource = process.env): string | undefined {
  const value = source[name];
  return value === undefined || value === "" ? undefined : value;
}

export class InvalidRootError extends Error {
  override readonly name = "InvalidRootError";
}

/** The state root. A relative CELL_ROOT is refused rather than resolved against the cwd. */
export function resolveRoot(source: EnvSource = process.env, home: string = homedir()): string {
  const configured = readEnv("CELL_ROOT", source);
  if (configured === undefined) {
    return join(home, ".cell");
  }
  if (!isAbsolute(configured)) {
    throw new InvalidRootError(`CELL_ROOT must be an absolute path, got ${configured}`);
  }
  return configured;
}
