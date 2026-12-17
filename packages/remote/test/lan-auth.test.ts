import { expect, mock, test } from "bun:test";

import {
  generateSandboxToken,
  generateToken,
  hashToken,
  mintServiceToken,
} from "../src/server/auth.js";
import {
  authenticateLanClient,
  generateLanToken,
  LAN_TOKEN_PREFIX,
  lanAuthFailureReason,
} from "../src/server/lan-auth.js";

const LAN_UNAUTHORIZED_BODY = '{"error":{"type":"authentication_error","code":"invalid_bearer"}}';

function requestWith(authorization: string | null): Request {
  const headers = new Headers();
  if (authorization !== null) headers.set("authorization", authorization);
  return new Request("http://x/v1/chat/completions", { method: "POST", headers });
}

function bearerRequest(token: string): Request {
  return requestWith(`Bearer ${token}`);
}

test("LAN tokens carry the prefix, 32 bytes of base64url and a matching hash", () => {
  const { token, hash } = generateLanToken();
  expect(token.startsWith(LAN_TOKEN_PREFIX)).toBe(true);
  expect(LAN_TOKEN_PREFIX).toBe("ll_lan_");
  // 32 random bytes encode to exactly 43 unpadded base64url characters.
  expect(token.length).toBe(LAN_TOKEN_PREFIX.length + 43);
  expect(token.slice(LAN_TOKEN_PREFIX.length)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(hash).toBe(hashToken(token));
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
});

test("1000 generated LAN tokens are all unique", () => {
  const tokens = new Set<string>();
  for (let i = 0; i < 1000; i += 1) tokens.add(generateLanToken().token);
  expect(tokens.size).toBe(1000);
});

test("a valid LAN token authenticates its client", () => {
  const { token, hash } = generateLanToken();
  const clients = [{ id: "client-one", tokenHash: hash }];
  const outcome = authenticateLanClient(bearerRequest(token), clients);
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.client === clients[0]).toBe(true);
});

test("the client type may carry extra fields", () => {
  const { token, hash } = generateLanToken();
  const clients = [
    { id: "client-one", tokenHash: hash, models: ["alias"], routes: ["chat.completions"] },
  ];
  const outcome = authenticateLanClient(bearerRequest(token), clients);
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.client.id).toBe("client-one");
});

// The refusal matrix: every non-LAN credential shape the tree mints is
// refused even when its hash is planted in a client entry, so a leaked
// hash can never promote a foreign token onto the LAN ingress.
test("agent, sandbox and relay tokens are refused even when their hashes are client entries", () => {
  const agent = generateToken();
  const sandbox = generateSandboxToken();
  const relay = mintServiceToken("test-credential", {
    node: "node-one",
    method: "inferenceRpc.submit",
    input: {},
    relayPrincipal: "test-relay-principal",
  });
  const foreign = [agent.token, sandbox, relay];
  for (const token of foreign) {
    const clients = [{ id: "client-one", tokenHash: hashToken(token) }];
    const outcome = authenticateLanClient(bearerRequest(token), clients);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.response.status).toBe(401);
    }
    expect(lanAuthFailureReason(bearerRequest(token), clients)).toBe("bad_prefix");
  }
});

test("a token longer than 128 characters is refused even when its hash is a client entry", () => {
  const token = `${LAN_TOKEN_PREFIX}${"a".repeat(200)}`;
  const clients = [{ id: "client-one", tokenHash: hashToken(token) }];
  const outcome = authenticateLanClient(bearerRequest(token), clients);
  expect(outcome.ok).toBe(false);
  expect(lanAuthFailureReason(bearerRequest(token), clients)).toBe("too_long");
});

test("a request without an authorization header is refused", () => {
  const { hash } = generateLanToken();
  const clients = [{ id: "client-one", tokenHash: hash }];
  const outcome = authenticateLanClient(requestWith(null), clients);
  expect(outcome.ok).toBe(false);
  expect(lanAuthFailureReason(requestWith(null), clients)).toBe("missing");
});

test("a non-Bearer scheme is refused", () => {
  const { token, hash } = generateLanToken();
  const clients = [{ id: "client-one", tokenHash: hash }];
  for (const header of [`Basic ${token}`, `Token ${token}`, token, `bearer ${token}`]) {
    const outcome = authenticateLanClient(requestWith(header), clients);
    expect(outcome.ok).toBe(false);
    expect(lanAuthFailureReason(requestWith(header), clients)).toBe("missing");
  }
});

test("a token that matches no client is refused", () => {
  const { token } = generateLanToken();
  const clients = [{ id: "client-one", tokenHash: hashToken("ll_lan_" + "b".repeat(43)) }];
  const outcome = authenticateLanClient(bearerRequest(token), clients);
  expect(outcome.ok).toBe(false);
  expect(lanAuthFailureReason(bearerRequest(token), clients)).toBe("no_match");
});

test("a disabled client is refused like any other failure", () => {
  const { token, hash } = generateLanToken();
  const clients = [{ id: "client-one", tokenHash: hash, disabled: true }];
  const outcome = authenticateLanClient(bearerRequest(token), clients);
  expect(outcome.ok).toBe(false);
  expect(lanAuthFailureReason(bearerRequest(token), clients)).toBe("disabled");
});

test("every client is hash-compared even when the first one matches", async () => {
  const { token, hash } = generateLanToken();
  // Capture the real export before mocking: after mock.module the namespace
  // binding itself points at the mock, so the original must be held aside.
  const actual = await import("../src/server/auth.js");
  const realMatches = actual.bearerHashMatches;
  const compared: string[] = [];
  await mock.module("../src/server/auth.js", () => ({
    ...actual,
    bearerHashMatches(token: string, expectedHashHex: string): boolean {
      compared.push(expectedHashHex);
      return realMatches(token, expectedHashHex);
    },
  }));
  try {
    const clients = [
      { id: "client-one", tokenHash: hash },
      { id: "client-two", tokenHash: hashToken("ll_lan_" + "c".repeat(43)) },
      { id: "client-three", tokenHash: hashToken("ll_lan_" + "d".repeat(43)) },
    ];
    const outcome = authenticateLanClient(bearerRequest(token), clients);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.client.id).toBe("client-one");
    expect(compared).toEqual(clients.map(({ tokenHash }) => tokenHash));
  } finally {
    await mock.module("../src/server/auth.js", () => ({
      ...actual,
      bearerHashMatches: realMatches,
    }));
  }
});

test("every 401 has the same constant body, headers and no secrets", async () => {
  const { token, hash } = generateLanToken();
  const agentToken = generateToken();
  const failures: {
    request: Request;
    clients: { id: string; tokenHash: string; disabled?: boolean }[];
  }[] = [
    { request: requestWith(null), clients: [{ id: "client-one", tokenHash: hash }] },
    {
      request: bearerRequest(agentToken.token),
      clients: [{ id: "client-one", tokenHash: hashToken(agentToken.token) }],
    },
    {
      request: bearerRequest(`${LAN_TOKEN_PREFIX}${"a".repeat(200)}`),
      clients: [
        { id: "client-one", tokenHash: hashToken(`${LAN_TOKEN_PREFIX}${"a".repeat(200)}`) },
      ],
    },
    { request: bearerRequest(token), clients: [] },
    {
      request: bearerRequest(token),
      clients: [{ id: "client-one", tokenHash: hash, disabled: true }],
    },
  ];
  const bodies: string[] = [];
  for (const failure of failures) {
    const outcome = authenticateLanClient(failure.request, failure.clients);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) continue;
    expect(outcome.response.status).toBe(401);
    expect(outcome.response.headers.get("www-authenticate")).toBe("Bearer");
    expect(outcome.response.headers.get("content-type")).toBe("application/json");
    const body = await outcome.response.text();
    expect(body).toBe(LAN_UNAUTHORIZED_BODY);
    bodies.push(body);
    expect(body.includes(token)).toBe(false);
    expect(body.includes(hash)).toBe(false);
    for (const client of failure.clients) expect(body.includes(client.id)).toBe(false);
  }
  expect(new Set(bodies).size).toBe(1);
});
