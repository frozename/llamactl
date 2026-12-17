import type { ManagedProfileParkingEvent } from "./managed-profile-demand-gateway.js";

import { atomicWriteFileSync } from "../atomic-write.js";

const MAX_CAPTURE_EVENTS = 4096;

export interface ManagedProfileParkingSnapshot {
  formatVersion: 1;
  instanceId: string;
  timeOriginMs: number;
  sampledAtMs: number;
  droppedEvents: number;
  events: ManagedProfileParkingEvent[];
}

export function createManagedProfileParkingCapture(capacity: number): {
  observeParking: (event: Readonly<ManagedProfileParkingEvent>) => undefined;
  snapshot: () => ManagedProfileParkingSnapshot;
} {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPTURE_EVENTS) {
    throw new RangeError("invalid managed profile parking capture capacity");
  }
  const entries: ManagedProfileParkingEvent[] = [];
  const instanceId = crypto.randomUUID();
  let cursor = 0;
  let droppedEvents = 0;
  return {
    observeParking: (event): undefined => {
      if (entries.length === capacity) droppedEvents++;
      entries[cursor] = event;
      cursor = (cursor + 1) % capacity;
    },
    snapshot: () => ({
      formatVersion: 1,
      instanceId,
      timeOriginMs: performance.timeOrigin,
      sampledAtMs: performance.now(),
      droppedEvents,
      events: structuredClone([...entries.slice(cursor), ...entries.slice(0, cursor)]),
    }),
  };
}

export interface ParkingSnapshotWriter {
  flush(): void;
}

// Serializes the current capture to `path` on demand (atomic rename, so a
// reader never sees a truncated snapshot). The caller owns the cadence.
export function createParkingSnapshotWriter(
  path: string,
  snapshot: () => ManagedProfileParkingSnapshot,
): ParkingSnapshotWriter {
  return {
    flush: (): void => {
      atomicWriteFileSync(path, JSON.stringify(snapshot()));
    },
  };
}
