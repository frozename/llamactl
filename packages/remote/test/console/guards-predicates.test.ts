// Issue frozename/llamactl#335 (batch 125) — predicate-level coverage for the
// console guards in src/console/guards.ts. The HTTP-level suites
// (guards.test.ts, batch.test.ts, session.test.ts) only ever see the guard the
// server happened to run first; these cases drive the pure Request predicates
// directly so the exact accept/reject rule is pinned per header:
//   * the Host allowlist is exact down to the bound port (DNS-rebinding, R4),
//   * Sec-Fetch-Site must be same-origin AND Origin must agree with Host (R5),
//   * the session nonce is matched by exact cookie name and exact UTF-8 bytes (R1/R3).

import { describe, expect, test } from "bun:test";

import {
  checkConsoleHost,
  checkConsoleSameOrigin,
  checkConsoleSession,
  type ConsoleSession,
  newConsoleSession,
} from "../../src/console/guards.js";

const PORT = 4599;
const OTHER_PORT = 4600;

function consoleRequest(headers: Record<string, string>): Request {
  return new Request(`http://127.0.0.1:${String(PORT)}/api/n/local/trpc/nodeList`, { headers });
}

// Narrows `Response | null` before the body is read, so a guard that stopped
// rejecting fails with the rule it broke instead of a TypeError on null.
async function expectRejected(
  denied: Response | null,
  status: number,
  error: string,
): Promise<void> {
  if (denied === null) {
    throw new Error(`guard allowed the request, expected ${String(status)} ${error}`);
  }
  expect(denied.status).toBe(status);
  expect(denied.headers.get("content-type")).toBe("application/json");
  const body: unknown = await denied.json();
  expect(body).toEqual({ error });
}

function expectAllowed(denied: Response | null): void {
  expect(denied).toBeNull();
}

describe("console host guard", () => {
  test("accepts both loopback spellings on the bound port", () => {
    expectAllowed(checkConsoleHost(consoleRequest({ host: `127.0.0.1:${String(PORT)}` }), PORT));
    expectAllowed(checkConsoleHost(consoleRequest({ host: `localhost:${String(PORT)}` }), PORT));
  });

  test("rejects the loopback spellings on any other port", async () => {
    for (const host of [
      `127.0.0.1:${String(OTHER_PORT)}`,
      `localhost:${String(OTHER_PORT)}`,
      `127.0.0.1:${String(PORT - 1)}`,
      `127.0.0.1:${String(PORT)}0`,
    ]) {
      await expectRejected(
        checkConsoleHost(consoleRequest({ host }), PORT),
        421,
        "misdirected_host",
      );
    }
  });

  test("rejects hosts that merely start or end with a loopback name", async () => {
    for (const host of [
      `127.0.0.1.evil.test:${String(PORT)}`,
      `evil.test.127.0.0.1:${String(PORT)}`,
      `x127.0.0.1:${String(PORT)}`,
      `localhost.evil.test:${String(PORT)}`,
      `127.0.0.1:${String(PORT)}.evil.test`,
    ]) {
      await expectRejected(
        checkConsoleHost(consoleRequest({ host }), PORT),
        421,
        "misdirected_host",
      );
    }
  });

  test("rejects a request that carries no Host header at all", async () => {
    const req = new Request(`http://127.0.0.1:${String(PORT)}/api/n/local/trpc/nodeList`);
    expect(req.headers.get("host")).toBeNull();
    await expectRejected(checkConsoleHost(req, PORT), 421, "misdirected_host");
  });

  test("rejects a non-loopback name even when it carries the bound port", async () => {
    for (const host of [
      `evil.test:${String(PORT)}`,
      `127.0.0.2:${String(PORT)}`,
      `:${String(PORT)}`,
    ]) {
      await expectRejected(
        checkConsoleHost(consoleRequest({ host }), PORT),
        421,
        "misdirected_host",
      );
    }
  });
});

describe("console same-origin guard", () => {
  test("accepts a same-origin request that carries no Origin header", () => {
    expectAllowed(
      checkConsoleSameOrigin(
        consoleRequest({ host: `127.0.0.1:${String(PORT)}`, "sec-fetch-site": "same-origin" }),
      ),
    );
  });

  test("accepts an Origin that matches the Host under either loopback spelling", () => {
    expectAllowed(
      checkConsoleSameOrigin(
        consoleRequest({
          host: `127.0.0.1:${String(PORT)}`,
          origin: `http://127.0.0.1:${String(PORT)}`,
          "sec-fetch-site": "same-origin",
        }),
      ),
    );
    expectAllowed(
      checkConsoleSameOrigin(
        consoleRequest({
          host: `localhost:${String(PORT)}`,
          origin: `http://localhost:${String(PORT)}`,
          "sec-fetch-site": "same-origin",
        }),
      ),
    );
  });

  test("rejects every Sec-Fetch-Site value that is not exactly same-origin", async () => {
    const headerSets: Record<string, string>[] = [
      { host: `127.0.0.1:${String(PORT)}` },
      { host: `127.0.0.1:${String(PORT)}`, "sec-fetch-site": "none" },
      { host: `127.0.0.1:${String(PORT)}`, "sec-fetch-site": "same-site" },
      { host: `127.0.0.1:${String(PORT)}`, "sec-fetch-site": "cross-site" },
    ];
    for (const headers of headerSets) {
      await expectRejected(
        checkConsoleSameOrigin(consoleRequest(headers)),
        403,
        "cross_site_request_forbidden",
      );
    }
  });

  test("rejects an Origin whose scheme, host or port disagrees with the Host", async () => {
    const badOrigins = [
      "http://evil.test",
      "https://127.0.0.1:4599",
      "http://127.0.0.1:4600",
      "http://localhost",
      "http://localhost:4599",
      "http://evil.test:4599",
      "127.0.0.1:4599",
      "null",
    ];
    for (const origin of badOrigins) {
      await expectRejected(
        checkConsoleSameOrigin(
          consoleRequest({
            host: `127.0.0.1:${String(PORT)}`,
            origin,
            "sec-fetch-site": "same-origin",
          }),
        ),
        403,
        "cross_site_request_forbidden",
      );
    }
  });
});

describe("console session cookie guard", () => {
  // The guard reads only cookieName + nonce, so a hand-built session is a
  // legal way to pin nonce matching against values newConsoleSession cannot
  // generate (the real nonce is hex and never carries `=`).
  function session(nonce: string): ConsoleSession {
    return {
      cookieName: `llamactl_console_${String(PORT)}`,
      nonce,
      setCookie: "",
    };
  }

  function cookieRequest(cookie: string | undefined): Request {
    return consoleRequest(cookie === undefined ? {} : { cookie });
  }

  test("issues a port-scoped HttpOnly SameSite=Strict cookie holding its own nonce", async () => {
    const issued = newConsoleSession(PORT);
    expect(issued.cookieName).toBe(`llamactl_console_${String(PORT)}`);
    expect(issued.nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.setCookie).toBe(
      `llamactl_console_${String(PORT)}=${issued.nonce}; Path=/; HttpOnly; SameSite=Strict`,
    );
    const roundTrip = consoleRequest({ cookie: `${issued.cookieName}=${issued.nonce}` });
    expectAllowed(checkConsoleSession(roundTrip, issued));
    const wrongPort = newConsoleSession(OTHER_PORT);
    await expectRejected(
      checkConsoleSession(
        consoleRequest({ cookie: `${issued.cookieName}=${issued.nonce}` }),
        wrongPort,
      ),
      401,
      "invalid_session",
    );
  });

  test("issues a different nonce on every call", () => {
    const seen = new Set<string>();
    for (const issued of [
      newConsoleSession(PORT),
      newConsoleSession(PORT),
      newConsoleSession(PORT),
    ]) {
      expect(seen.has(issued.nonce)).toBe(false);
      seen.add(issued.nonce);
    }
  });

  test("rejects a missing cookie header and a header without the session name", async () => {
    const issued = newConsoleSession(PORT);
    await expectRejected(
      checkConsoleSession(cookieRequest(undefined), issued),
      401,
      "invalid_session",
    );
    await expectRejected(
      checkConsoleSession(cookieRequest("llamactl_console_1=deadbeef; other=1"), issued),
      401,
      "invalid_session",
    );
  });

  test("matches the cookie name exactly, never as a substring", async () => {
    const issued = newConsoleSession(PORT);
    const spoofed = [
      `x${issued.cookieName}=${issued.nonce}; ${issued.cookieName}=wrong`,
      `${issued.cookieName}x=${issued.nonce}`,
      `llamactl_console_${String(OTHER_PORT)}=${issued.nonce}`,
      ` ${issued.cookieName}x=${issued.nonce}; ${issued.cookieName}=wrong`,
    ];
    for (const cookie of spoofed) {
      await expectRejected(
        checkConsoleSession(cookieRequest(cookie), issued),
        401,
        "invalid_session",
      );
    }
  });

  test("finds the session cookie at any position in the header", () => {
    const issued = newConsoleSession(PORT);
    const cookie = `foo=bar; ${issued.cookieName}=${issued.nonce}; baz=qux`;
    expectAllowed(checkConsoleSession(cookieRequest(cookie), issued));
  });

  test("keeps everything after the first = when reading the cookie value", async () => {
    const padded = session("YWJjZGVmZ2hpamts==");
    expectAllowed(
      checkConsoleSession(cookieRequest(`${padded.cookieName}=YWJjZGVmZ2hpamts==`), padded),
    );
    const singlePad = session("YWJjZGVmZ2hpamts=");
    expectAllowed(
      checkConsoleSession(cookieRequest(`${singlePad.cookieName}=YWJjZGVmZ2hpamts=`), singlePad),
    );
    await expectRejected(
      checkConsoleSession(cookieRequest(`${padded.cookieName}=YWJjZGVmZ2hpamts==extra`), padded),
      401,
      "invalid_session",
    );
  });

  test("rejects a cookie pair with no value and one with an empty name", async () => {
    const issued = newConsoleSession(PORT);
    await expectRejected(
      checkConsoleSession(cookieRequest(`${issued.cookieName}=`), issued),
      401,
      "invalid_session",
    );
    await expectRejected(
      checkConsoleSession(cookieRequest(`=${issued.nonce}; ${issued.cookieName}=wrong`), issued),
      401,
      "invalid_session",
    );
  });

  test("rejects nonces of the wrong byte length without throwing", async () => {
    const issued = newConsoleSession(PORT);
    // 64 characters but 65 UTF-8 bytes: the byte-length guard, not the string
    // length, is what keeps timingSafeEqual from throwing on a mismatched pair.
    const multibyte = `\u00e9${issued.nonce.slice(1)}`;
    expect(multibyte.length).toBe(issued.nonce.length);
    const wrongLength = [
      issued.nonce.slice(1),
      issued.nonce.slice(0, -1),
      issued.nonce.slice(0, 32),
      `${issued.nonce}0`,
      `0${issued.nonce}`,
      multibyte,
    ];
    for (const presented of wrongLength) {
      await expectRejected(
        checkConsoleSession(cookieRequest(`${issued.cookieName}=${presented}`), issued),
        401,
        "invalid_session",
      );
    }
  });

  test("compares every byte of the nonce, not a prefix", async () => {
    const issued = newConsoleSession(PORT);
    const flip = (index: number): string =>
      `${issued.nonce.slice(0, index)}${issued.nonce.charAt(index) === "0" ? "1" : "0"}${issued.nonce.slice(index + 1)}`;
    for (const presented of [flip(63), flip(0), flip(32)]) {
      expect(presented).not.toBe(issued.nonce);
      await expectRejected(
        checkConsoleSession(cookieRequest(`${issued.cookieName}=${presented}`), issued),
        401,
        "invalid_session",
      );
    }
    expectAllowed(
      checkConsoleSession(cookieRequest(`${issued.cookieName}=${issued.nonce}`), issued),
    );
  });
});
