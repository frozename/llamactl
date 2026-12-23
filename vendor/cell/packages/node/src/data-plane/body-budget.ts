const defaultBodyBudgetBytes = 1024 * 1024 * 1024;

const receiving = new Set<string>();
let reservedBytes = 0;
const reservedByClient = new Map<string, number>();

export function reserveSyncBody(
  leaseId: string,
  clientId: string,
  bytes: number,
  limit = defaultBodyBudgetBytes,
  perClient = Math.floor(limit / 2),
): (() => void) | undefined {
  const held = reservedByClient.get(clientId) ?? 0;
  if (
    receiving.has(leaseId) ||
    !(reservedBytes + bytes <= limit) ||
    (held > 0 && !(held + bytes <= perClient))
  )
    return undefined;
  receiving.add(leaseId);
  reservedBytes += bytes;
  reservedByClient.set(clientId, held + bytes);
  return () => {
    reservedBytes -= bytes;
    receiving.delete(leaseId);
    const remaining = (reservedByClient.get(clientId) ?? 0) - bytes;
    if (remaining <= 0) reservedByClient.delete(clientId);
    else reservedByClient.set(clientId, remaining);
  };
}
