import { expect, test } from "bun:test";

import type { ManagedProfileParkingEvent } from "../src/proxy/managed-profile-demand-gateway.js";

import { createManagedProfileParkingCapture } from "../src/proxy/managed-profile-parking-capture.js";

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
