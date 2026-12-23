import type { SandboxKind } from "@cell/contract";

import { createHash } from "node:crypto";

export function deriveWorkspaceKey(
  client: string,
  kind: SandboxKind,
  repoKey: string | undefined,
  leaseId: string,
): string {
  const hash = createHash("sha256");
  for (const field of [
    client,
    kind,
    repoKey === undefined ? "lease" : "repo",
    repoKey ?? leaseId,
  ]) {
    // Byte lengths distinguish tuples that would otherwise have identical concatenations.
    const bytes = Buffer.from(field, "utf8");
    hash.update(`${String(bytes.length)}:`).update(bytes);
  }
  return hash.digest("hex");
}
