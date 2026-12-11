import { AcquireRequestSchema, ExecArgsSchema } from "@cell/contract";
import { posix } from "node:path";

import type { ClientFileSystem } from "./client-filesystem.js";

import { decodeWireJson } from "./json.js";

type Repository = {
  readonly worktree: string;
  readonly repoKey: string;
  readonly untracked: readonly string[];
};

type ClientState = {
  readonly client: string;
  readonly repositories: readonly Repository[];
  readonly execEnv: Record<string, string>;
};

export const wireText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function absolutePath(path: string): string {
  if (!posix.isAbsolute(path) || path.includes("\0") || /[\\\uD800-\uDFFF]/u.test(path)) {
    throw new TypeError("Expected an absolute POSIX path");
  }
  const normalized = posix.normalize(path);
  return normalized === "/" ? normalized : normalized.replace(/\/$/, "");
}

export function pathParts(path: string): string[] {
  const parts = path.split("/");
  if (
    path.includes("\0") ||
    /[\\\uD800-\uDFFF]/u.test(path) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new TypeError("Invalid source path");
  }
  return parts;
}

export function protectedComponent(part: string): boolean {
  const folded = part.toLowerCase();
  return folded === ".git" || folded === "node_modules";
}

function repository(value: unknown): Repository {
  if (
    typeof value !== "object" ||
    value === null ||
    !("worktree" in value) ||
    typeof value.worktree !== "string" ||
    !("repoKey" in value) ||
    typeof value.repoKey !== "string"
  ) {
    throw new TypeError("Invalid repository configuration");
  }
  const untracked: unknown = "untracked" in value ? value.untracked : [];
  if (
    !Array.isArray(untracked) ||
    !untracked.every((item): item is string => typeof item === "string")
  ) {
    throw new TypeError("Invalid untracked allowlist");
  }
  AcquireRequestSchema.shape.requirements.shape.repoKey.parse(value.repoKey);
  return { worktree: absolutePath(value.worktree), repoKey: value.repoKey, untracked };
}

export async function readClientState(
  fs: ClientFileSystem,
  stateDir: string,
): Promise<ClientState> {
  const value = decodeWireJson(wireText.decode(await fs.readFile(stateDir, "client.json")));
  if (
    typeof value !== "object" ||
    value === null ||
    !("client" in value) ||
    !("repositories" in value) ||
    !Array.isArray(value.repositories)
  ) {
    throw new TypeError("Invalid client state");
  }
  const repositories = value.repositories.map(repository);
  if (new Set(repositories.map(({ worktree }) => worktree)).size !== repositories.length) {
    throw new TypeError("Duplicate repository configuration");
  }
  return {
    client: AcquireRequestSchema.shape.client.parse(value.client),
    repositories,
    execEnv: ExecArgsSchema.shape.env.parse("execEnv" in value ? value.execEnv : {}),
  };
}
