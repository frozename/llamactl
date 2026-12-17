import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ManagedProfileParkingEvent } from "../src/proxy/managed-profile-demand-gateway.js";

import {
  createManagedProfileParkingCapture,
  createParkingSnapshotWriter,
  type ManagedProfileParkingSnapshot,
} from "../src/proxy/managed-profile-parking-capture.js";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "../src/safe-fs.js";

function event(requestId: number): ManagedProfileParkingEvent {
  return { kind: "leave", requestId, atMs: requestId * 4, outcome: "cancelled" };
}

test("bounds retention and reports the overwritten prefix in observation order", () => {
  const capture = createManagedProfileParkingCapture(2);
  for (const value of [event(3), event(1), event(2), event(4)]) capture.observeParking(value);
  const snapshot = capture.snapshot();
  expect(snapshot.formatVersion).toBe(1);
  expect(snapshot.droppedEvents).toBe(2);
  expect(snapshot.events).toEqual([event(2), event(4)]);
  expect(snapshot.timeOriginMs).toBe(performance.timeOrigin);
  expect(snapshot.instanceId).toBe(capture.snapshot().instanceId);
  expect(snapshot.instanceId).not.toBe(createManagedProfileParkingCapture(2).snapshot().instanceId);
  capture.observeParking(event(5));
  expect(snapshot.events).toEqual([event(2), event(4)]);
});

test("rejects invalid capture limits before any observer is created", () => {
  for (const value of [-1, 0, 0.5, 4097, Number.NaN]) {
    expect(() => createManagedProfileParkingCapture(value)).toThrow(RangeError);
  }
});

describe("parking snapshot writer", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    let dir: string | undefined;
    while ((dir = tempDirs.pop()) !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "mpg-parking-writer-"));
    tempDirs.push(dir);
    return dir;
  }

  function snapshot(
    droppedEvents = 0,
    events: ManagedProfileParkingEvent[] = [],
  ): ManagedProfileParkingSnapshot {
    return {
      formatVersion: 1,
      instanceId: "instance-a",
      timeOriginMs: 0,
      sampledAtMs: 0,
      droppedEvents,
      events,
    };
  }

  test("a missing directory does not throw and logs exactly once across repeated failures", async () => {
    const dir = tempDir();
    const lines: string[] = [];
    const writer = createParkingSnapshotWriter(
      join(dir, "missing", "shadow.json"),
      () => snapshot(),
      (line) => {
        lines.push(line);
      },
    );
    expect(await writer.flush()).toBe(false);
    expect(await writer.flush()).toBe(false);
    expect(lines).toEqual([JSON.stringify({ event: "profile_parking_snapshot_write_error" })]);
  });

  test("an unchanged count skips the write", async () => {
    const dir = tempDir();
    const file = join(dir, "shadow.json");
    const writer = createParkingSnapshotWriter(
      file,
      () => snapshot(),
      () => undefined,
    );
    expect(await writer.flush()).toBe(true);
    const first = statSync(file).mtimeMs;
    expect(await writer.flush()).toBe(true);
    expect(statSync(file).mtimeMs).toBe(first);
  });

  test("a changed count writes a mode-0600 newline-terminated snapshot", async () => {
    const dir = tempDir();
    const file = join(dir, "shadow.json");
    const writer = createParkingSnapshotWriter(
      file,
      () => snapshot(0, [event(1)]),
      () => undefined,
    );
    expect(await writer.flush()).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = await Bun.file(file).text();
    expect(text.endsWith("\n")).toBe(true);
    expect(text.slice(0, -1)).toBe(JSON.stringify(snapshot(0, [event(1)])));
  });

  test("a failed rename leaves no temporary file", async () => {
    const dir = tempDir();
    const file = join(dir, "shadow.json");
    mkdirSync(file);
    const writer = createParkingSnapshotWriter(
      file,
      () => snapshot(),
      () => undefined,
    );
    expect(await writer.flush()).toBe(false);
    expect(readdirSync(dir).filter((name) => name.startsWith(".shadow.json."))).toEqual([]);
  });

  test("a planted file at the temporary name is never clobbered", async () => {
    const dir = tempDir();
    const file = join(dir, "shadow.json");
    const uuid = "00000000-0000-4000-8000-000000000000";
    const planted = join(dir, `.shadow.json.${uuid}.tmp`);
    writeFileSync(planted, "planted", "utf8");
    const lines: string[] = [];
    const uuidSpy = spyOn(crypto, "randomUUID").mockImplementation(() => uuid);
    try {
      const writer = createParkingSnapshotWriter(
        file,
        () => snapshot(0, [event(1)]),
        (line) => {
          lines.push(line);
        },
      );
      expect(await writer.flush()).toBe(false);
    } finally {
      uuidSpy.mockRestore();
    }
    expect(await Bun.file(planted).text()).toBe("planted");
    expect(await Bun.file(file).exists()).toBe(false);
    expect(lines).toEqual([JSON.stringify({ event: "profile_parking_snapshot_write_error" })]);
  });

  test("the default logger reports write errors on stderr", async () => {
    const dir = tempDir();
    const stderr: string[] = [];
    const stdout: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]): void => {
      stderr.push(args.map(String).join(" "));
    });
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]): void => {
      stdout.push(args.map(String).join(" "));
    });
    try {
      const writer = createParkingSnapshotWriter(join(dir, "missing", "shadow.json"), () =>
        snapshot(),
      );
      expect(await writer.flush()).toBe(false);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
    expect(stderr).toEqual([JSON.stringify({ event: "profile_parking_snapshot_write_error" })]);
    expect(stdout).toEqual([]);
  });

  test("concurrent flushes share one write", async () => {
    const dir = tempDir();
    let snapshots = 0;
    const writer = createParkingSnapshotWriter(
      join(dir, "shadow.json"),
      () => {
        snapshots += 1;
        return snapshot();
      },
      () => undefined,
    );
    expect(await Promise.all([writer.flush(), writer.flush()])).toEqual([true, true]);
    expect(snapshots).toBe(1);
  });
});
