import type { ControlRequest, ControlResult } from "@cell/node";

import { type SandboxOffer, SandboxOfferSchema } from "@cell/contract";
import { afterEach, beforeEach, expect, test } from "bun:test";

import type { SandboxService } from "../src/sandbox/procedures.js";

import cellPin from "../../../vendor/cell.pin.json" with { type: "json" };
import { router } from "../src/router.js";
import { publishSandboxService } from "../src/sandbox/procedures.js";

const operator = router.createCaller({}).sandbox;
const client = router.createCaller({
  sandboxClaims: { clientId: "ci", priorityCap: 2, maintenance: false },
}).sandbox;
const limits = { memGiB: 6, cpuPct: 100, pids: 1024, timeoutS: 900, outputMaxBytes: 16777216 };
const offer: SandboxOffer = {
  node: "fixture",
  enabled: true,
  draining: true,
  os: "linux",
  arch: "arm64",
  cpuCount: 4,
  flavours: ["linux-container"],
  kinds: ["check"],
  classes: [
    {
      id: "check-standard",
      kind: "check",
      flavours: ["linux-container"],
      limits,
      maxTtlS: 900,
      network: { runtime: "none", prepare: "none" },
    },
  ],
  toolchains: { bun: ["1.4.3"] },
  contract: "v1",
  pool: { memGiB: 24, usedGiB: 0, cpuQuotaPct: 400, slots: { total: 4, used: 0 } },
  host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 1, freeInodesPct: 100 },
  guard: { state: "open", probes: [] },
};

type Recorded = ControlRequest & { method: string };
const calls: Recorded[] = [];
let clientIds: readonly string[];
let offerReply: ControlResult<SandboxOffer>;
let beforeOfferReply:
  | ((request: ControlRequest) => ControlResult<SandboxOffer> | undefined)
  | undefined;
let restore: (() => void) | undefined;

function recorded<T>(
  method: string,
  data: T,
): (request: ControlRequest) => Promise<ControlResult<T>> {
  return (request: ControlRequest): Promise<ControlResult<T>> => {
    calls.push({ ...request, method });
    return Promise.resolve({ ok: true, data });
  };
}

function fakeService(): SandboxService {
  return {
    clientIds: () => clientIds,
    clientBearer: (id, procedure) => `${id}:${procedure}`,
    operatorBearer: () => "operator",
    control: {
      offer: (request): Promise<ControlResult<SandboxOffer>> => {
        calls.push({ ...request, method: "offer" });
        return Promise.resolve(beforeOfferReply?.(request) ?? offerReply);
      },
      acquire: recorded("acquire", { ok: false, reason: "Draining", detail: "fixture" } as const),
      renew: recorded("renew", { ok: false, reason: "Unknown" } as const),
      release: recorded("release", { released: true } as const),
      list: recorded("list", []),
      events: (request): Promise<never> => {
        calls.push({ ...request, method: "events" });
        return Promise.reject(new Error("unexpected events"));
      },
      drain: recorded("drain", { draining: false }),
    },
  };
}

beforeEach(() => {
  calls.length = 0;
  clientIds = ["ci", "other"];
  offerReply = { ok: true, data: offer };
  beforeOfferReply = undefined;
  restore = publishSandboxService(fakeService());
});

afterEach(() => {
  restore?.();
  restore = undefined;
});

test("a disabled sandbox answers published false with reason disabled", async () => {
  restore?.();
  restore = undefined;
  expect(await operator.operatorOffer({})).toEqual({ published: false, reason: "disabled" });
});

test("a published sandbox answers Cell's offer unchanged with the vendored commit", async () => {
  const answer = await operator.operatorOffer({});
  expect(answer).toEqual({ published: true, offer, cell_commit: cellPin.commit });
  if (!answer.published) throw new Error("expected a published offer");
  expect(SandboxOfferSchema.parse(answer.offer)).toEqual(offer);
  expect(answer.offer.draining).toBe(true);
  expect(
    answer.offer.classes.map(({ kind, flavours, network }) => [kind, flavours, network]),
  ).toEqual([["check", ["linux-container"], { runtime: "none", prepare: "none" }]]);
});

test("the read uses only an offer-scoped credential and touches no lease", async () => {
  await operator.operatorOffer(undefined);
  expect(calls).toEqual([{ method: "offer", bearer: "ci:sandbox.offer", input: {} }]);
});

test("sandbox client claims are refused FORBIDDEN before the service is consulted", async () => {
  expect(await client.operatorOffer({}).catch((error: unknown) => error)).toMatchObject({
    code: "FORBIDDEN",
  });
  expect(calls).toEqual([]);
});

test.each([[{ node: "fixture" }], [null], [[]], ["{}"]])(
  "input other than an empty object is refused: %j",
  async (input) => {
    expect(await operator.operatorOffer(input).catch((error: unknown) => error)).toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(calls).toEqual([]);
  },
);

test("a published service without live clients answers disabled", async () => {
  clientIds = [];
  expect(await operator.operatorOffer({})).toEqual({ published: false, reason: "disabled" });
  expect(calls).toEqual([]);
});

test("a node error keeps its code and message", async () => {
  offerReply = { ok: false, error: { code: "INTERNAL_SERVER_ERROR", message: "Node fixture" } };
  expect(await operator.operatorOffer({}).catch((error: unknown) => error)).toMatchObject({
    code: "INTERNAL_SERVER_ERROR",
    message: "Node fixture",
  });
});

const unauthorized: ControlResult<SandboxOffer> = {
  ok: false,
  error: { code: "UNAUTHORIZED", message: "Unauthorized" },
};

test("a client revoked before Cell checks its credential falls through to the next live client", async () => {
  beforeOfferReply = ({ bearer }): ControlResult<SandboxOffer> | undefined => {
    if (bearer?.startsWith("ci:") !== true) return undefined;
    clientIds = ["other"];
    return unauthorized;
  };
  expect(await operator.operatorOffer({})).toEqual({
    published: true,
    offer,
    cell_commit: cellPin.commit,
  });
  expect(calls.map(({ bearer }) => bearer)).toEqual(["ci:sandbox.offer", "other:sandbox.offer"]);
});

test("the last live client revoked mid-read answers disabled", async () => {
  clientIds = ["ci"];
  beforeOfferReply = (): ControlResult<SandboxOffer> => {
    clientIds = [];
    return unauthorized;
  };
  expect(await operator.operatorOffer({})).toEqual({ published: false, reason: "disabled" });
});

test("UNAUTHORIZED for a client that is still live keeps its code", async () => {
  offerReply = unauthorized;
  expect(await operator.operatorOffer({}).catch((error: unknown) => error)).toMatchObject({
    code: "UNAUTHORIZED",
  });
  expect(calls).toHaveLength(1);
});
