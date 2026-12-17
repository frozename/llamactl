import { basename, dirname, join } from "node:path";

import type { ManagedProfileParkingEvent } from "./managed-profile-demand-gateway.js";

import { open, rename, unlink } from "../safe-fs.js";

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
  flush(): Promise<boolean>;
}

async function publish(file: string, snapshot: ManagedProfileParkingSnapshot): Promise<void> {
  const temporary = join(dirname(file), `.${basename(file)}.${crypto.randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(snapshot) + "\n");
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

// Serializes the current capture to `file` on demand (atomic rename, so a
// reader never sees a truncated snapshot). The caller owns the cadence.
export function createParkingSnapshotWriter(
  file: string,
  snapshot: () => ManagedProfileParkingSnapshot,
  logLine: (line: string) => void = (line: string): void => {
    console.error(line);
  },
): ParkingSnapshotWriter {
  let pending: Promise<boolean> | undefined;
  let previousCount = -1;
  let reportedError = false;
  const write = async (): Promise<boolean> => {
    try {
      const current = snapshot();
      const count = current.droppedEvents + current.events.length;
      if (count === previousCount) return true;
      await publish(file, current);
      previousCount = count;
      reportedError = false;
      return true;
    } catch {
      if (!reportedError) {
        logLine(JSON.stringify({ event: "profile_parking_snapshot_write_error" }));
        reportedError = true;
      }
      return false;
    }
  };
  return {
    flush(): Promise<boolean> {
      pending ??= write().finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}
