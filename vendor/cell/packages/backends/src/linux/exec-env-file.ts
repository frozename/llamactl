import { mkdir, rm, writeFile } from "node:fs/promises";

import type { InvocationState } from "./container.js";

import { confinedIO } from "./dependency-cache.js";

export async function writeExecEnvFile(
  root: string,
  execEnvDir: string,
  path: string,
  environment: Readonly<Record<string, string>>,
): Promise<void> {
  try {
    await confinedIO(root, execEnvDir, mkdir, { recursive: true, mode: 0o700 });
    await confinedIO(
      root,
      path,
      writeFile,
      Object.entries(environment)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    await removeExecEnvFile(root, path);
    throw error;
  }
}

export async function removeExecEnvFile(root: string, path: string | undefined): Promise<void> {
  if (path === undefined) return;
  try {
    await confinedIO(root, path, rm, { force: true });
  } catch {
    // Removal is best-effort; it must never mask the launch or its failure.
  }
}

export function markLaunched(invocation: InvocationState): void {
  if (invocation.state !== "pending") throw new Error("invocation cancelled before launch");
  invocation.state = "launched";
}

export function markFailed(invocation: InvocationState): void {
  if (invocation.state === "pending") invocation.state = "cancelled";
  if (invocation.state === "launched") invocation.state = "exited";
}
