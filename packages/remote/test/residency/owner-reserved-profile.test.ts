// Part of #335: pin createReservedProfileApply's deadline bounds, busy latch, cancellation and refusal payloads.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import type { ResidencyApplyProfileResult } from "../../src/residency/apply-profile.js";
import type { IdleProfileWindow } from "../../src/residency/owner-activity.js";
import type { ReservedProfileMutation } from "../../src/residency/profile-protocol.js";

import { residencyApplyProfileRefusal } from "../../src/residency/apply-profile.js";
import { createReservedProfileApply } from "../../src/residency/owner-reserved-profile.js";
import { MANAGED_PROFILE_RESERVATION_MAX_MS } from "../../src/residency/profile-protocol.js";

const NODE = "owner-a";
const NOW = 1_800_000_000_000;

const ok: ResidencyApplyProfileResult = {
  ok: true,
  outcome: "stops-and-starts-ran",
  dryRun: false,
  node: NODE,
  from: "interactive",
  to: "maintenance",
  steps: [],
  deferred: [],
};

const notIdle = residencyApplyProfileRefusal({
  reason: "OwnerNotIdle",
  detail: "busy",
  node: NODE,
  from: "interactive",
  to: "maintenance",
});

afterEach(() => {
  setSystemTime();
});

function mutation(over: Partial<ReservedProfileMutation> = {}): ReservedProfileMutation {
  return {
    version: 1,
    node: NODE,
    from: "interactive",
    to: "maintenance",
    expectedOperationId: "op-1",
    deadlineMs: NOW + 1_000,
    confirm: true,
    ...over,
  };
}

function clientSignal(): AbortSignal {
  return new AbortController().signal;
}

function refusalPayload(reason: string, detail: string): ResidencyApplyProfileResult {
  return {
    ok: false,
    dryRun: false,
    outcome: "refused",
    node: NODE,
    from: "interactive",
    to: "maintenance",
    steps: [],
    deferred: [],
    refusal: { reason, detail },
  };
}

describe("createReservedProfileApply", () => {
  test("refuses a foreign node before touching the owner", async () => {
    setSystemTime(new Date(NOW));
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return Promise.resolve(ok);
      },
      clientSignal(),
    );

    const result = await apply(mutation({ node: "foreign" }), clientSignal());

    expect(result).toEqual({
      ok: false,
      dryRun: false,
      outcome: "refused",
      node: NODE,
      from: "interactive",
      to: "maintenance",
      steps: [],
      deferred: [],
      refusal: {
        reason: "ManagedOwnerRequired",
        detail: "send the request to its owner",
      },
    });
    expect(calls).toHaveLength(0);
  });

  test.each([
    { label: "at the deadline", deadlineMs: NOW },
    { label: "after the deadline", deadlineMs: NOW - 1 },
  ])("refuses a reservation $label", async ({ deadlineMs }) => {
    setSystemTime(new Date(NOW));
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return Promise.resolve(ok);
      },
      clientSignal(),
    );

    const result = await apply(mutation({ deadlineMs }), clientSignal());

    expect(result).toEqual(
      refusalPayload("ReservationDeadlineExceeded", "the reservation expired"),
    );
    expect(calls).toHaveLength(0);
  });

  test("refuses a reservation at the deadline as expired even while the busy latch is held", async () => {
    setSystemTime(new Date(NOW));
    const calls: IdleProfileWindow[] = [];
    const pending = Promise.withResolvers<ResidencyApplyProfileResult>();
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return pending.promise;
      },
      clientSignal(),
    );

    const first = apply(mutation(), clientSignal());
    expect(calls).toHaveLength(1);

    const atDeadline = await apply(mutation({ deadlineMs: NOW }), clientSignal());

    expect(atDeadline).toEqual(
      refusalPayload("ReservationDeadlineExceeded", "the reservation expired"),
    );
    expect(calls).toHaveLength(1);

    pending.resolve(ok);
    expect(await first).toBe(ok);
  });

  test("accepts the owner deadline ceiling and refuses one millisecond beyond it", async () => {
    setSystemTime(new Date(NOW));
    expect(MANAGED_PROFILE_RESERVATION_MAX_MS).toBe(30_000);
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return Promise.resolve(ok);
      },
      clientSignal(),
    );

    const accepted = await apply(
      mutation({ deadlineMs: NOW + MANAGED_PROFILE_RESERVATION_MAX_MS }),
      clientSignal(),
    );
    expect(accepted).toBe(ok);
    expect(calls).toHaveLength(1);

    const refused = await apply(
      mutation({ deadlineMs: NOW + MANAGED_PROFILE_RESERVATION_MAX_MS + 1 }),
      clientSignal(),
    );
    expect(refused).toEqual(
      refusalPayload(
        "ReservationInvalidDeadline",
        "the reservation window exceeds the owner limit",
      ),
    );
    expect(calls).toHaveLength(1);
  });

  test("hands the mutation fields and a live composed signal to tryApply", async () => {
    setSystemTime(new Date(NOW));
    const input = mutation();
    const calls: IdleProfileWindow[] = [];
    let signalWasAbortSignal = false;
    let signalWasAborted = true;
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        signalWasAbortSignal = window.signal instanceof AbortSignal;
        signalWasAborted = window.signal.aborted;
        return Promise.resolve(ok);
      },
      clientSignal(),
    );

    const result = await apply(input, clientSignal());

    expect(result).toBe(ok);
    expect(calls).toHaveLength(1);
    const window = calls[0]!;
    expect(window.from).toBe(input.from);
    expect(window.to).toBe(input.to);
    expect(window.expectedOperationId).toBe(input.expectedOperationId);
    expect(window.deadlineMs).toBe(input.deadlineMs);
    expect(signalWasAbortSignal).toBe(true);
    expect(signalWasAborted).toBe(false);
  });

  test("returns a non-OwnerNotIdle refusal untouched", async () => {
    setSystemTime(new Date(NOW));
    const changed = residencyApplyProfileRefusal({
      reason: "ProfileSelectionChanged",
      detail: "the owner committed a different selection",
      node: NODE,
      from: "interactive",
      to: "maintenance",
    });
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return Promise.resolve(changed);
      },
      clientSignal(),
    );

    const result = await apply(mutation(), clientSignal());

    expect(result).toBe(changed);
    expect(calls).toHaveLength(1);
  });

  test("retries OwnerNotIdle on the same composed signal", async () => {
    setSystemTime(new Date(NOW));
    const calls: IdleProfileWindow[] = [];
    const scripted = [notIdle, ok];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return Promise.resolve(scripted.shift() ?? ok);
      },
      clientSignal(),
    );

    const result = await apply(mutation(), clientSignal());

    expect(result).toBe(ok);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.signal).toBe(calls[0]!.signal);
  });

  test("holds the busy latch until the pending reservation settles", async () => {
    setSystemTime(new Date(NOW));
    const calls: IdleProfileWindow[] = [];
    const pending = Promise.withResolvers<ResidencyApplyProfileResult>();
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return pending.promise;
      },
      clientSignal(),
    );

    const first = apply(mutation(), clientSignal());
    expect(calls).toHaveLength(1);
    const second = await apply(mutation(), clientSignal());

    expect(second).toEqual(refusalPayload("NodeBusy", "a reservation already waits on this owner"));
    expect(calls).toHaveLength(1);

    pending.resolve(ok);
    expect(await first).toBe(ok);

    const third = await apply(mutation(), clientSignal());
    expect(third).toBe(ok);
    expect(calls).toHaveLength(2);
  });

  test("releases the busy latch when tryApply rejects", async () => {
    setSystemTime(new Date(NOW));
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return calls.length === 1 ? Promise.reject(new Error("boom")) : Promise.resolve(ok);
      },
      clientSignal(),
    );

    const failure = await apply(mutation(), clientSignal()).catch((error: unknown) => error);
    if (!(failure instanceof Error)) throw new Error("expected the first reservation to reject");
    expect(failure.message).toBe("boom");
    expect(calls).toHaveLength(1);

    const next = await apply(mutation(), clientSignal());
    expect(next).toBe(ok);
    expect(calls).toHaveLength(2);
  });

  test("client abort cancels the reservation retry", async () => {
    setSystemTime(new Date(NOW));
    const client = new AbortController();
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        client.abort();
        return Promise.resolve(notIdle);
      },
      clientSignal(),
    );

    const result = await apply(mutation({ deadlineMs: NOW + 1_000 }), client.signal);

    expect(result).toEqual(refusalPayload("ReservationCancelled", "the reservation was cancelled"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal.aborted).toBe(true);
  });

  test("an already-aborted shutdown cancels before the first tryApply", async () => {
    setSystemTime(new Date(NOW));
    const shutdown = new AbortController();
    shutdown.abort();
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        return Promise.resolve(ok);
      },
      shutdown.signal,
    );

    const result = await apply(mutation(), undefined);

    expect(result).toEqual(refusalPayload("ReservationCancelled", "the reservation was cancelled"));
    expect(calls).toHaveLength(0);
  });

  test("shutdown abort inside tryApply cancels the retry", async () => {
    setSystemTime(new Date(NOW));
    const shutdown = new AbortController();
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        shutdown.abort();
        return Promise.resolve(notIdle);
      },
      shutdown.signal,
    );

    const result = await apply(mutation(), undefined);

    expect(result).toEqual(refusalPayload("ReservationCancelled", "the reservation was cancelled"));
    expect(calls).toHaveLength(1);
  });

  test("an elapsed deadline is not reported as cancellation", async () => {
    setSystemTime(new Date(NOW));
    const calls: IdleProfileWindow[] = [];
    const apply = createReservedProfileApply(
      NODE,
      (window) => {
        calls.push(window);
        setSystemTime(new Date(NOW + 1_000));
        return Promise.resolve(notIdle);
      },
      clientSignal(),
    );

    const result = await apply(mutation({ deadlineMs: NOW + 1_000 }), clientSignal());

    expect(result).toEqual(
      refusalPayload("ReservationDeadlineExceeded", "the reservation expired"),
    );
    expect(calls).toHaveLength(1);
  });
});
