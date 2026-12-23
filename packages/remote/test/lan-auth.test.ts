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

test("every client is hash-compared even when the first one matches", () => {
  const { token, hash } = generateLanToken();
  // Each entry records when its stored hash is read: a full scan reads
  // every entry's hash exactly once, whichever position the match holds.
  const read: string[] = [];
  const recorded = (id: string, tokenHash: string): { id: string; readonly tokenHash: string } => ({
    id,
    get tokenHash(): string {
      read.push(id);
      return tokenHash;
    },
  });
  const clients = [
    recorded("client-one", hash),
    recorded("client-two", hashToken("ll_lan_" + "c".repeat(43))),
    recorded("client-three", hashToken("ll_lan_" + "d".repeat(43))),
  ];
  const outcome = authenticateLanClient(bearerRequest(token), clients);
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.client.id).toBe("client-one");
  expect(read).toEqual(["client-one", "client-two", "client-three"]);
});

type AnyClient = { id: string; tokenHash?: unknown; disabled?: unknown };

/** Clients with loose runtime shapes, as an unvalidated config could hold them. */
function loose(clients: AnyClient[]): { id: string; tokenHash: string; disabled?: boolean }[] {
  return clients as unknown as { id: string; tokenHash: string; disabled?: boolean }[];
}

/**
 * A request whose headers object hands the raw authorization string to
 * extractBearer unchanged, skipping the whitespace stripping and the NUL
 * rejection a real `Headers` applies.
 */
function rawAuthorizationRequest(authorization: string): Request {
  return {
    headers: { get: (name: string) => (name === "authorization" ? authorization : null) },
  } as unknown as Request;
}

const LAN_401_HEADERS = ["content-type", "www-authenticate"];

async function expectConstant401(
  request: Request,
  clients: AnyClient[],
  secrets: string[],
): Promise<void> {
  const outcome = authenticateLanClient(request, loose(clients));
  expect(outcome.ok).toBe(false);
  if (outcome.ok) return;
  const { response } = outcome;
  expect(response.status).toBe(401);
  expect([...response.headers.keys()].sort()).toEqual(LAN_401_HEADERS);
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("www-authenticate")).toBe("Bearer");
  const body = await response.text();
  expect(body).toBe(LAN_UNAUTHORIZED_BODY);
  const surfaces = [body, ...[...response.headers.entries()].flat()];
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    for (const surface of surfaces) expect(surface.includes(secret)).toBe(false);
  }
}

test("every refusal reason gets the same 401: exact headers, constant body, no token, hash or client id", async () => {
  const { token, hash } = generateLanToken();
  const agentToken = generateToken().token;
  const longToken = `${LAN_TOKEN_PREFIX}${"a".repeat(200)}`;
  const nulToken = `${LAN_TOKEN_PREFIX}${"e".repeat(43)}\0`;
  const cases: {
    reason: string;
    request: Request;
    presented: string;
    clients: AnyClient[];
  }[] = [
    {
      reason: "missing",
      request: requestWith(null),
      presented: token,
      clients: [{ id: "client-missing", tokenHash: hash }],
    },
    {
      reason: "bad_prefix",
      request: bearerRequest(agentToken),
      presented: agentToken,
      clients: [{ id: "client-foreign", tokenHash: hashToken(agentToken) }],
    },
    {
      reason: "bad_prefix",
      request: rawAuthorizationRequest(`Bearer ${nulToken}`),
      presented: nulToken.slice(0, -1),
      clients: [{ id: "client-nul", tokenHash: hashToken(nulToken) }],
    },
    {
      reason: "too_long",
      request: bearerRequest(longToken),
      presented: longToken,
      clients: [{ id: "client-long", tokenHash: hashToken(longToken) }],
    },
    { reason: "no_match", request: bearerRequest(token), presented: token, clients: [] },
    {
      reason: "no_match",
      request: bearerRequest(token),
      presented: token,
      clients: [
        { id: "client-other", tokenHash: hashToken(`${LAN_TOKEN_PREFIX}${"b".repeat(43)}`) },
      ],
    },
    {
      reason: "disabled",
      request: bearerRequest(token),
      presented: token,
      clients: [{ id: "client-disabled", tokenHash: hash, disabled: true }],
    },
  ];
  const seen = new Set<string>();
  for (const failure of cases) {
    expect(lanAuthFailureReason(failure.request, loose(failure.clients))).toBe(
      failure.reason as never,
    );
    seen.add(failure.reason);
    const secrets = [failure.presented, hashToken(failure.presented)];
    for (const client of failure.clients) {
      secrets.push(client.id);
      if (typeof client.tokenHash === "string") secrets.push(client.tokenHash);
    }
    await expectConstant401(failure.request, failure.clients, secrets);
  }
  expect([...seen].sort()).toEqual(["bad_prefix", "disabled", "missing", "no_match", "too_long"]);
});

// A stored hash that is not exactly 64 lowercase hex characters is a
// non-match, never an exception: one bad entry must not lock out the
// valid tokens of every other client in the same list.
const MALFORMED_HASHES: { label: string; tokenHash?: unknown; omit?: true }[] = [
  { label: "non-hex prefix", tokenHash: "zz" + "a".repeat(62) },
  { label: "32 hex then 32 non-hex", tokenHash: "a".repeat(32) + "g".repeat(32) },
  { label: "uppercase hex", tokenHash: "A".repeat(64) },
  { label: "63 hex", tokenHash: "a".repeat(63) },
  { label: "65 hex", tokenHash: "a".repeat(65) },
  { label: "128 hex", tokenHash: "a".repeat(128) },
  { label: "empty string", tokenHash: "" },
  { label: "undefined", tokenHash: undefined },
  { label: "missing", omit: true },
  { label: "null", tokenHash: null },
  { label: "number", tokenHash: 42 },
  { label: "object", tokenHash: { length: 64 } },
];

function malformedClient(entry: (typeof MALFORMED_HASHES)[number], id: string): AnyClient {
  return entry.omit ? { id } : { id, tokenHash: entry.tokenHash };
}

for (const entry of MALFORMED_HASHES) {
  test(`a client with a malformed hash (${entry.label}) is a non-match and never throws`, () => {
    const { token, hash } = generateLanToken();
    const valid = { id: "client-valid", tokenHash: hash };
    const bad = malformedClient(entry, "client-bad");
    for (const clients of [[bad], [bad, valid], [valid, bad]]) {
      const run = (): unknown => authenticateLanClient(bearerRequest(token), loose(clients));
      expect(run).not.toThrow();
      expect(() => lanAuthFailureReason(bearerRequest(token), loose(clients))).not.toThrow();
    }
    // Alone, the malformed entry matches nothing.
    expect(lanAuthFailureReason(bearerRequest(token), loose([bad]))).toBe("no_match");
    // Beside it, another client's valid token still authenticates, in either order.
    for (const clients of [
      [bad, valid],
      [valid, bad],
    ]) {
      const outcome = authenticateLanClient(bearerRequest(token), loose(clients));
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.client.id).toBe("client-valid");
      expect(lanAuthFailureReason(bearerRequest(token), loose(clients))).toBeNull();
    }
  });
}

test("an uppercase copy of a real hash does not authenticate its token", () => {
  const { token, hash } = generateLanToken();
  const clients = loose([{ id: "client-upper", tokenHash: hash.toUpperCase() }]);
  expect(authenticateLanClient(bearerRequest(token), clients).ok).toBe(false);
  expect(lanAuthFailureReason(bearerRequest(token), clients)).toBe("no_match");
});

test("non-object client entries are skipped without throwing", () => {
  const { token, hash } = generateLanToken();
  const clients = [null, undefined, 7, "x", { id: "client-valid", tokenHash: hash }];
  const outcome = authenticateLanClient(bearerRequest(token), loose(clients as AnyClient[]));
  expect(outcome.ok).toBe(true);
  expect(lanAuthFailureReason(bearerRequest(token), loose([null] as unknown as AnyClient[]))).toBe(
    "no_match",
  );
});

test("a disabled duplicate refuses the token whichever order it holds", () => {
  const { token, hash } = generateLanToken();
  const enabled = { id: "client-enabled", tokenHash: hash };
  const disabled = { id: "client-disabled", tokenHash: hash, disabled: true };
  for (const clients of [
    [enabled, disabled],
    [disabled, enabled],
  ]) {
    const outcome = authenticateLanClient(bearerRequest(token), clients);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.response.status).toBe(401);
    expect(lanAuthFailureReason(bearerRequest(token), clients)).toBe("disabled");
  }
});

test("an enabled duplicate authenticates as the first matching entry", () => {
  const { token, hash } = generateLanToken();
  const clients = [
    { id: "client-first", tokenHash: hash },
    { id: "client-second", tokenHash: hash, disabled: false },
  ];
  const outcome = authenticateLanClient(bearerRequest(token), clients);
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.client.id).toBe("client-first");
});

test("disabled counts as set for any value other than false or undefined", () => {
  const { token, hash } = generateLanToken();
  for (const disabled of ["true", 1, "false", 0, null, "", {}]) {
    const clients = loose([{ id: "client-one", tokenHash: hash, disabled }]);
    expect(authenticateLanClient(bearerRequest(token), clients).ok).toBe(false);
    expect(lanAuthFailureReason(bearerRequest(token), clients)).toBe("disabled");
  }
  for (const clients of [
    [{ id: "client-one", tokenHash: hash, disabled: false }],
    [{ id: "client-one", tokenHash: hash, disabled: undefined }],
    [{ id: "client-one", tokenHash: hash }],
  ]) {
    expect(authenticateLanClient(bearerRequest(token), clients).ok).toBe(true);
  }
});

test("the bare prefix and short or garbage suffixes are a plain no_match", async () => {
  const { hash } = generateLanToken();
  const clients: AnyClient[] = [
    { id: "client-one", tokenHash: hash },
    { id: "client-two", tokenHash: hashToken(`${LAN_TOKEN_PREFIX}${"f".repeat(43)}`) },
  ];
  for (const presented of [
    LAN_TOKEN_PREFIX,
    `${LAN_TOKEN_PREFIX}x`,
    `${LAN_TOKEN_PREFIX}!@#$%^&*()[]{}<>?~|`,
    `${LAN_TOKEN_PREFIX}${"=".repeat(43)}`,
  ]) {
    expect(lanAuthFailureReason(bearerRequest(presented), loose(clients))).toBe("no_match");
    await expectConstant401(bearerRequest(presented), clients, [
      presented,
      hashToken(presented),
      "client-one",
      "client-two",
      hash,
    ]);
  }
});

test("a 128-character token authenticates and a 129-character one is too_long", () => {
  const at128 = `${LAN_TOKEN_PREFIX}${"A".repeat(128 - LAN_TOKEN_PREFIX.length)}`;
  const at129 = `${LAN_TOKEN_PREFIX}${"A".repeat(129 - LAN_TOKEN_PREFIX.length)}`;
  expect(at128.length).toBe(128);
  expect(at129.length).toBe(129);
  const clients = [
    { id: "client-128", tokenHash: hashToken(at128) },
    { id: "client-129", tokenHash: hashToken(at129) },
  ];
  const outcome = authenticateLanClient(bearerRequest(at128), clients);
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.client.id).toBe("client-128");
  expect(authenticateLanClient(bearerRequest(at129), clients).ok).toBe(false);
  expect(lanAuthFailureReason(bearerRequest(at129), clients)).toBe("too_long");
});

test("the prefix is case-sensitive and must lead the token", () => {
  const suffix = "h".repeat(43);
  for (const presented of [`LL_LAN_${suffix}`, `ll_agt_${LAN_TOKEN_PREFIX}${suffix}`]) {
    const clients = [{ id: "client-one", tokenHash: hashToken(presented) }];
    expect(authenticateLanClient(bearerRequest(presented), clients).ok).toBe(false);
    expect(lanAuthFailureReason(bearerRequest(presented), clients)).toBe("bad_prefix");
  }
});

// extractBearer trims surrounding whitespace (String.prototype.trim), and a
// real Headers strips leading and trailing HTTP whitespace and rejects NUL
// outright. So a leading space or trailing newline never reaches the LAN
// check: the presented token is the trimmed one, and the padded form's
// planted hash never matches. A NUL does survive trim, so it reaches the
// LAN check, which refuses any control or whitespace character as bad_prefix.
test("surrounding whitespace is trimmed before the LAN check and NUL is refused as bad_prefix", () => {
  const bare = `${LAN_TOKEN_PREFIX}${"k".repeat(43)}`;
  expect(() => new Headers({ authorization: `Bearer ${bare}\0` })).toThrow();
  for (const padded of [` ${bare}`, `${bare}\n`, `${bare}\r\n`, `\t${bare}`]) {
    // The padded form's own hash is planted: it never matches, since the
    // padding is gone by the time the token is hashed.
    const plantedPadded = [{ id: "client-padded", tokenHash: hashToken(padded) }];
    const request = rawAuthorizationRequest(`Bearer ${padded}`);
    expect(lanAuthFailureReason(request, plantedPadded)).toBe("no_match");
    // The same request is the bare credential.
    const plantedBare = [{ id: "client-bare", tokenHash: hashToken(bare) }];
    expect(lanAuthFailureReason(request, plantedBare)).toBeNull();
  }
  for (const withControl of [
    `${bare}\0`,
    `${LAN_TOKEN_PREFIX}\0${"k".repeat(43)}`,
    `${bare}\u0001`,
  ]) {
    const clients = [{ id: "client-control", tokenHash: hashToken(withControl) }];
    const request = rawAuthorizationRequest(`Bearer ${withControl}`);
    expect(authenticateLanClient(request, clients).ok).toBe(false);
    expect(lanAuthFailureReason(request, clients)).toBe("bad_prefix");
  }
  // Interior whitespace survives trim and is refused the same way.
  const spaced = `${LAN_TOKEN_PREFIX}${"k".repeat(20)} ${"k".repeat(22)}`;
  const spacedClients = [{ id: "client-spaced", tokenHash: hashToken(spaced) }];
  expect(lanAuthFailureReason(bearerRequest(spaced), spacedClients)).toBe("bad_prefix");
});

test("generateLanToken draws exactly 32 bytes from node:crypto randomBytes", async () => {
  const actual = await import("node:crypto");
  const realRandomBytes = actual.randomBytes;
  const sizes: number[] = [];
  await mock.module("node:crypto", () => ({
    ...actual,
    randomBytes(size: number): Buffer {
      sizes.push(size);
      return Buffer.alloc(size, 0xab);
    },
  }));
  try {
    const { token, hash } = generateLanToken();
    expect(sizes).toEqual([32]);
    expect(token).toBe(`${LAN_TOKEN_PREFIX}${Buffer.alloc(32, 0xab).toString("base64url")}`);
    expect(hash).toBe(hashToken(token));
  } finally {
    await mock.module("node:crypto", () => ({ ...actual, randomBytes: realRandomBytes }));
  }
  // The real source is back: two tokens differ.
  expect(generateLanToken().token).not.toBe(generateLanToken().token);
});
