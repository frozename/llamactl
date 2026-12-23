import { type ManifestEntry, type SyncPlanResponse, SyncPlanResponseSchema } from "@cell/contract";

function sameEntry(left: ManifestEntry, right: ManifestEntry): boolean {
  if (left.type !== right.type || left.size !== right.size || left.mtime !== right.mtime) {
    return false;
  }
  if (left.type === "symlink" && right.type === "symlink") {
    return left.link === right.link;
  }
  if (left.mode !== right.mode) {
    return false;
  }
  return left.type !== "file" || (right.type === "file" && left.sha256 === right.sha256);
}

function byteOrder(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

export function calculatePlan(
  current: readonly ManifestEntry[],
  desired: readonly ManifestEntry[],
  planId: string,
  stale: readonly string[] = [],
): SyncPlanResponse {
  const old = new Map(current.map((entry) => [entry.path, entry]));
  const next = new Map(desired.map((entry) => [entry.path, entry]));
  const need = desired
    .filter((entry) => {
      const previous = old.get(entry.path);
      return previous === undefined || !sameEntry(previous, entry);
    })
    .map(({ path }) => path)
    .sort(byteOrder);
  const removed = current
    .filter((entry) => {
      const replacement = next.get(entry.path);
      return replacement?.type !== entry.type;
    })
    .map(({ path }) => path)
    .sort(byteOrder);
  const remove = [
    ...new Set([
      ...removed,
      ...stale.filter(
        (path) =>
          !path.split("/").some((part) => [".git", "node_modules"].includes(part.toLowerCase())),
      ),
    ]),
  ].sort(byteOrder);
  return SyncPlanResponseSchema.parse({ planId, need, remove });
}
