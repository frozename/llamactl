const defaultBodyBudgetBytes = 1024 * 1024 * 1024;

const receiving = new Set<string>();
let reservedBytes = 0;

export function reserveSyncBody(
  leaseId: string,
  bytes: number,
  limit = defaultBodyBudgetBytes,
): (() => void) | undefined {
  if (receiving.has(leaseId) || !(reservedBytes + bytes <= limit)) return undefined;
  receiving.add(leaseId);
  reservedBytes += bytes;
  return () => {
    reservedBytes -= bytes;
    receiving.delete(leaseId);
  };
}
