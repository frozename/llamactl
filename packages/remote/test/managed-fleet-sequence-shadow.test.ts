import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";

import type { FleetSequenceObservation } from "../src/proxy/managed-fleet-sequence-shadow.js";
import type { ManagedProfileDemandOwner } from "../src/proxy/managed-profile-demand-gateway.js";

import { createManagedProfileDemandGateway } from "../src/proxy/managed-profile-demand-gateway.js";

const keys = generateKeyPairSync("ed25519");
const url = "https://gateway.invalid/v1/chat/completions";
const binding = {
  alias: "real-model",
  ownerNodeId: "owner-1",
  profile: "profile-1",
  workload: "run-1",
};
const body = JSON.stringify({ model: binding.alias, messages: [{ role: "user", content: "hi" }] });
const stamp = 42_000;

function signed(overrides: Record<string, unknown> = {}): string {
  const payload = Buffer.from(
    JSON.stringify({
      version: 1,
      ordering: "serialized",
      handoff: "handoff-1",
      claim: "b".repeat(64),
      sequence: "e".repeat(64),
      seat: "seat-1",
      owner: binding.ownerNodeId,
      model: binding.alias,
      url,
      bodyDigest: createHash("sha256").update(body).digest("hex"),
      requestId: "request-1",
      issuedAt: stamp - 100,
      expiresAt: stamp + 29_900,
      ...overrides,
    }),
  ).toString("base64url");
  return (
    payload +
    "." +
    sign(null, Buffer.from("penumbra-fleet-request-v1." + payload), keys.privateKey).toString(
      "base64url",
    )
  );
}

interface ShadowFixture {
  dispatch: (request: Request) => Promise<Response>;
  observations: FleetSequenceObservation[];
  forwarded: Headers[];
}

function setup(
  isClaimCurrent: (
    query: { handoff: string; claim: string },
    signal: AbortSignal,
  ) => Promise<boolean>,
): ShadowFixture {
  const observations: FleetSequenceObservation[] = [];
  const forwarded: Headers[] = [];
  const owner: ManagedProfileDemandOwner = {
    readState: () =>
      Promise.resolve({
        ownerNodeId: binding.ownerNodeId,
        ledger: "available",
        profile: { kind: "selected", profile: binding.profile },
        claims: [{ workload: binding.workload, state: "resident" }],
        leases: [{ workload: binding.workload, phase: "open" }],
      }),
    apply: () => Promise.reject(new Error("must remain resident")),
    hasServingModel: () => Promise.resolve(true),
    chat: (req) => {
      forwarded.push(req.headers);
      return Promise.resolve(new Response(req.body));
    },
  };
  const dispatch = createManagedProfileDemandGateway({
    bindings: [binding],
    ownerFor: () => owner,
    fallback: (req) => {
      forwarded.push(req.headers);
      return new Response("untouched fallback");
    },
    sequenceShadow: {
      publicKey: keys.publicKey,
      audience: url,
      seatFor: () => "seat-1",
      isClaimCurrent,
      observe: (event) => {
        observations.push(event);
      },
      now: () => stamp,
    },
  });
  return { dispatch, observations, forwarded };
}

function call(token?: string, { value = body, where = url, id = "request-1" } = {}): Request {
  const headers = new Headers({
    "content-type": "application/json",
    authorization: "Bearer provider",
  });
  if (token !== undefined) {
    headers.set("x-penumbra-fleet-receipt", token);
    headers.set("x-penumbra-fleet-request-id", id);
  }
  return new Request(where, { method: "POST", headers, body: value });
}

test("observes exact serialized Penumbra proofs without forwarding control headers", async () => {
  const checks: unknown[] = [];
  const { dispatch, observations, forwarded } = setup((query) => {
    checks.push(query);
    return Promise.resolve(true);
  });
  const response = await dispatch(call(signed()));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
  expect(checks).toEqual([{ handoff: "handoff-1", claim: "b".repeat(64) }]);
  expect(observations).toHaveLength(1);
  expect(observations[0]).toMatchObject({
    ownerNodeId: binding.ownerNodeId,
    profile: binding.profile,
    ordering: "serialized",
    sequence: "e".repeat(64),
  });
  expect(JSON.stringify(observations[0])).not.toMatch(/handoff-1|request-1|Bearer/);
  expect(forwarded[0]?.get("x-penumbra-fleet-receipt")).toBeNull();
  expect(forwarded[0]?.get("x-penumbra-fleet-request-id")).toBeNull();
  expect(forwarded[0]?.get("authorization")).toBe("Bearer provider");
});

function tamper(token: string): string {
  const [payload, signature] = token.split(".") as [string, string];
  return payload + "." + (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
}

test("ignores forged, renamed, expired, wrong-recipient and non-current proofs", async () => {
  const checks: unknown[] = [];
  const { dispatch, observations, forwarded } = setup((query) => {
    checks.push(query);
    return Promise.resolve(false);
  });
  const requests = [
    call(),
    call(tamper(signed())),
    call(signed({ ordering: "independent" })),
    call(signed({ owner: "owner-2" })),
    call(signed({ seat: "seat-2" })),
    call(signed(), { value: body + " " }),
    call(signed(), { id: "request-2" }),
    call(signed(), { where: url.replace("gateway.invalid", "other.invalid") }),
    call(signed({ issuedAt: stamp - 30_000, expiresAt: stamp })),
    call(signed(), { value: body.replace(binding.alias, "unregistered") }),
    call(signed()),
  ];
  for (const req of requests) expect((await dispatch(req)).status).toBe(200);
  expect(checks).toHaveLength(1);
  expect(observations).toEqual([]);
  expect(forwarded.every((h) => !h.has("x-penumbra-fleet-receipt"))).toBe(true);
});

test("uses the existing serving result while claim readback is pending, and bounds concurrent probes", async () => {
  let calls = 0;
  let signal: AbortSignal | undefined;
  const release: ((flag: boolean) => void)[] = [];
  const { dispatch, observations } = setup((_query, abort) => {
    calls++;
    signal = abort;
    return new Promise<boolean>((resolve) => {
      release.push(resolve);
    });
  });
  for (let i = 0; i < 40; i++) expect((await dispatch(call(signed()))).status).toBe(200);
  expect(calls).toBe(32);
  expect(signal?.aborted).toBe(false);
  expect(observations).toEqual([]);
  await Bun.sleep(300);
  expect(signal?.aborted).toBe(true);
  expect((await dispatch(call(signed()))).status).toBe(200);
  expect(calls).toBe(32);
  for (const finish of release) finish(true);
  await Promise.resolve();
  expect(observations).toEqual([]);
  expect((await dispatch(call(signed()))).status).toBe(200);
  expect(calls).toBe(33);
});

test("counts a real continuation separately from retries of the same signed logical request", async () => {
  const { dispatch, observations } = setup(() => Promise.resolve(true));
  const initial = signed();
  const continuation = signed({ requestId: "request-2" });
  expect((await dispatch(call(initial))).status).toBe(200);
  expect((await dispatch(call(initial))).status).toBe(200);
  expect((await dispatch(call(continuation, { id: "request-2" }))).status).toBe(200);
  expect(observations).toHaveLength(2);
  expect(observations.map((event) => event.sequence)).toEqual(["e".repeat(64), "e".repeat(64)]);
  expect(observations[0]?.logicalRequest).not.toBe(observations[1]?.logicalRequest);
});
