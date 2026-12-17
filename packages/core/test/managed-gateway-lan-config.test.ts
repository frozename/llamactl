import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createLanConfigCache,
  lanAllowFromCoversAllIpv4,
  lanConfigFileStampsEqual,
  lanFileHasUnsafeOwnerOrMode,
  lookupAliasCap,
  type ManagedGatewayLanConfig,
  ManagedGatewayLanConfigSchema,
  readManagedGatewayLanConfig,
  writeManagedGatewayLanConfig,
} from "../src/config/managed-gateway-lan-config.js";
import {
  chmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "../src/safe-fs.js";

const DEPS = {
  otherCredentialHashes: [] as readonly string[],
  bindingAliases: ["alias-a", "alias-b"],
};
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

let dir: string;
let certFile: string;
let keyFile: string;

function configPath(): string {
  return join(dir, "lan.json");
}

function rawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    listen: "127.0.0.1",
    port: 8443,
    tls: { certFile, keyFile },
    allowFrom: ["192.0.2.0/24"],
    aliasCaps: { "alias-a": 2 },
    audit: { file: join(dir, "audit.jsonl") },
    clients: [
      {
        id: "client-a",
        tokenHash: HASH_A,
        models: ["alias-a"],
        routes: ["chat.completions"],
        maxInFlight: 1,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
    ...overrides,
  };
}

function writeRaw(overrides: Record<string, unknown> = {}): string {
  const path = configPath();
  writeFileSync(path, JSON.stringify(rawConfig(overrides)));
  return path;
}

beforeEach((): void => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-lan-config-"));
  certFile = join(dir, "cert.pem");
  keyFile = join(dir, "key.pem");
  writeFileSync(certFile, "cert\n", { mode: 0o644 });
  chmodSync(certFile, 0o644);
  writeFileSync(keyFile, "key\n", { mode: 0o600 });
  chmodSync(keyFile, 0o600);
});

afterEach((): void => {
  rmSync(dir, { recursive: true, force: true });
});

test("accepts a valid config with safe file modes", (): void => {
  const path = writeRaw();
  const result = readManagedGatewayLanConfig(path, DEPS);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.plaintextWarning).toBe(false);
  expect(result.config.maxBodyBytes).toBe(4 * 1024 * 1024);
  expect(result.config.maxInFlightTotal).toBe(4);
  expect(result.config.requestTimeoutSec).toBe(960);
  expect(result.config.clients[0]?.activateModels).toEqual([]);
  expect(result.config.audit.maxBytes).toBe(64 * 1024 * 1024);
  expect(result.config.audit.keep).toBe(2);
});

test("bounds audit maxBytes and keep", (): void => {
  for (const audit of [
    { file: join(dir, "audit.jsonl"), maxBytes: 1023 },
    { file: join(dir, "audit.jsonl"), keep: -1 },
    { file: join(dir, "audit.jsonl"), keep: 6 },
  ]) {
    expect(readManagedGatewayLanConfig(writeRaw({ audit }), DEPS).ok).toBe(false);
  }
  for (const audit of [
    { file: join(dir, "audit.jsonl"), maxBytes: 1024 },
    { file: join(dir, "audit.jsonl"), keep: 0 },
  ]) {
    expect(readManagedGatewayLanConfig(writeRaw({ audit }), DEPS).ok).toBe(true);
  }
});

test("accepts plaintext tls and flags plaintextWarning", (): void => {
  const path = writeRaw({ tls: { plaintext: true } });
  const result = readManagedGatewayLanConfig(path, DEPS);
  expect(result.ok).toBe(true);
  expect(result.ok && result.plaintextWarning).toBe(true);
});

test("rejects a hostname listen address", (): void => {
  const path = writeRaw({ listen: "gateway.example" });
  const result = readManagedGatewayLanConfig(path, DEPS);
  expect(result.ok).toBe(false);
});

test("accepts literal IPv4, IPv6 and loopback listen addresses", (): void => {
  for (const listen of ["127.0.0.1", "::1", "192.0.2.7", "2001:db8::7"]) {
    const path = writeRaw({ listen });
    const result = readManagedGatewayLanConfig(path, DEPS);
    expect(result.ok).toBe(true);
  }
});

test("refuses every unspecified-address spelling unless allowWildcard is set", (): void => {
  const unspecified = [
    "0.0.0.0",
    "::",
    "::0",
    "0::0",
    "0000::",
    "0:0:0:0:0:0:0:0",
    "::ffff:0.0.0.0",
    "::FFFF:0.0.0.0",
    "::ffff:0:0",
    "::0.0.0.0",
  ];
  for (const listen of unspecified) {
    const refused = readManagedGatewayLanConfig(writeRaw({ listen }), DEPS);
    expect(refused.ok).toBe(false);
    const allowed = readManagedGatewayLanConfig(writeRaw({ listen, allowWildcard: true }), DEPS);
    expect(allowed.ok).toBe(true);
    const explicitFalse = readManagedGatewayLanConfig(
      writeRaw({ listen, allowWildcard: false }),
      DEPS,
    );
    expect(explicitFalse.ok).toBe(false);
  }
});

test("refuses multicast and broadcast listen addresses even with allowWildcard", (): void => {
  for (const listen of ["224.0.0.1", "239.255.255.255", "255.255.255.255", "ff00:0:0:0:0:0:0:0"]) {
    const result = readManagedGatewayLanConfig(writeRaw({ listen, allowWildcard: true }), DEPS);
    expect(result.ok).toBe(false);
  }
});

test("refuses mapped and compatible multicast and broadcast listen forms", (): void => {
  const cases: [string, string][] = [
    ["::ffff:224.0.0.1", "multicast"],
    ["::FFFF:239.255.255.255", "multicast"],
    ["::224.0.0.1", "multicast"],
    ["::ffff:255.255.255.255", "broadcast"],
    ["::255.255.255.255", "broadcast"],
  ];
  for (const [listen, kind] of cases) {
    const result = readManagedGatewayLanConfig(writeRaw({ listen, allowWildcard: true }), DEPS);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).toBe(`listen: listen must not be a ${kind} address`);
  }
  // The same embedding of a unicast address is still accepted.
  expect(readManagedGatewayLanConfig(writeRaw({ listen: "::ffff:192.0.2.7" }), DEPS).ok).toBe(true);
});

test("refuses ports that collide with llamactl reserved ports", (): void => {
  for (const port of [7944, 7947, 7843, 17951, 17953, 17967]) {
    const result = readManagedGatewayLanConfig(writeRaw({ port }), DEPS);
    expect(result.ok).toBe(false);
  }
  expect(readManagedGatewayLanConfig(writeRaw({ port: 7945 }), DEPS).ok).toBe(true);
  expect(readManagedGatewayLanConfig(writeRaw({ port: 80 }), DEPS).ok).toBe(false);
});

test("requires every allowFrom entry to be a valid CIDR", (): void => {
  for (const allowFrom of [["192.0.2.1"], ["gateway.example/24"], ["192.0.2.0/33"], []]) {
    const result = readManagedGatewayLanConfig(writeRaw({ allowFrom }), DEPS);
    expect(result.ok).toBe(false);
  }
  expect(readManagedGatewayLanConfig(writeRaw({ allowFrom: ["2001:db8::/32"] }), DEPS).ok).toBe(
    true,
  );
});

test("refuses a /0 allowFrom prefix unless allowAnySource is explicit", (): void => {
  for (const cidr of ["0.0.0.0/0", "::/0"]) {
    expect(readManagedGatewayLanConfig(writeRaw({ allowFrom: [cidr] }), DEPS).ok).toBe(false);
    expect(
      readManagedGatewayLanConfig(writeRaw({ allowFrom: [cidr], allowAnySource: true }), DEPS).ok,
    ).toBe(true);
  }
});

test("refuses allowFrom entries broader than IPv4 /8 or IPv6 /16 without allowAnySource", (): void => {
  // A short IPv6 prefix away from the zero block, so the /16 rule alone refuses it.
  const broad = ["0.0.0.0/1", "128.0.0.0/1", "0.0.0.0/7", "::/1", "::/15", "8000::/1"];
  for (const cidr of broad) {
    expect(readManagedGatewayLanConfig(writeRaw({ allowFrom: [cidr] }), DEPS).ok).toBe(false);
    expect(
      readManagedGatewayLanConfig(writeRaw({ allowFrom: [cidr], allowAnySource: true }), DEPS).ok,
    ).toBe(true);
  }
  // 2001::/16 would contain Teredo 2001::/32; 2400::/16 embeds no IPv4.
  for (const cidr of ["0.0.0.0/8", "2400::/16"]) {
    expect(readManagedGatewayLanConfig(writeRaw({ allowFrom: [cidr] }), DEPS).ok).toBe(true);
  }
});

test("refuses allowFrom entries covering the mapped or compatible IPv4 block", (): void => {
  const broad = [
    "::ffff:0:0/96",
    "::ffff:0.0.0.0/96",
    "::FFFF:0:0/96",
    "0:0:0:0:0:ffff:0:0/96",
    "::/80",
    "::/64",
    "::/96",
    "::0.0.0.0/96",
    "::ffff:0.0.0.0/97",
    "::ffff:128.0.0.0/97",
    "::ffff:0.0.0.0/103",
    "::0.0.0.0/97",
  ];
  for (const cidr of broad) {
    expect(readManagedGatewayLanConfig(writeRaw({ allowFrom: [cidr] }), DEPS).ok).toBe(false);
    expect(
      readManagedGatewayLanConfig(writeRaw({ allowFrom: [cidr], allowAnySource: true }), DEPS).ok,
    ).toBe(true);
  }
  for (const cidr of ["::ffff:0.0.0.0/104", "::ffff:192.0.2.0/120", "::1/128", "2001:db8::/96"]) {
    expect(readManagedGatewayLanConfig(writeRaw({ allowFrom: [cidr] }), DEPS).ok).toBe(true);
  }
});

function allowFromIssue(allowFrom: string[]): string | undefined {
  const parsed = ManagedGatewayLanConfigSchema.safeParse(rawConfig({ allowFrom }));
  return parsed.error?.issues.find((issue) => issue.path[0] === "allowFrom")?.message;
}

function acceptsAllowFrom(cidr: string, allowAnySource?: true): boolean {
  return ManagedGatewayLanConfigSchema.safeParse(rawConfig({ allowFrom: [cidr], allowAnySource }))
    .success;
}

test("accepts IPv6 prefixes shorter than /16 that lie within link-local or unique-local scope", (): void => {
  for (const cidr of ["fe80::/10", "fe80::/12", "fc00::/7", "fd00::/8", "fd00::/15"]) {
    expect(acceptsAllowFrom(cidr)).toBe(true);
  }
  // Prefixes that straddle or contain a LAN scope keep the /16 floor.
  for (const cidr of ["fe00::/9", "fc00::/6", "fe00::/8", "fe00::/7", "f000::/4"]) {
    expect(acceptsAllowFrom(cidr)).toBe(false);
    expect(acceptsAllowFrom(cidr, true)).toBe(true);
  }
  // The same prefix length away from a LAN scope is still refused.
  expect(acceptsAllowFrom("2000::/10")).toBe(false);
});

test("names the minimum prefix and the LAN-scope exception in breadth refusals", (): void => {
  expect(allowFromIssue(["fe00::/9"])).toBe(
    "an IPv6 allowFrom entry must be /16 or longer, or lie within link-local fe80::/10 or unique-local fc00::/7, unless allowAnySource: true",
  );
  expect(allowFromIssue(["10.0.0.0/7"])).toBe(
    "an IPv4 allowFrom entry must be /8 or longer unless allowAnySource: true",
  );
});

test("refuses allowFrom entries that contain or equal an IPv4 translation prefix", (): void => {
  const broad = [
    // NAT64 well-known prefix and anything containing it
    "64:ff9b::/96",
    "64:ff9b::/64",
    "64::/16",
    // NAT64 local-use prefix and anything containing it
    "64:ff9b:1::/48",
    "64:ff9b::/32",
    // SIIT
    "::ffff:0:0:0/96",
    "0:0:0:0:ffff::/80",
    "0:0:0:0:fffe::/79",
    // 6to4
    "2002::/16",
    "2000::/14",
  ];
  for (const cidr of broad) {
    expect(acceptsAllowFrom(cidr)).toBe(false);
    expect(acceptsAllowFrom(cidr, true)).toBe(true);
  }
  expect(allowFromIssue(["2002::/16"])).toBe(
    "an allowFrom entry must not contain an IPv4-embedding block (::ffff:0:0/96, ::/96, ::ffff:0:0:0/96, 64:ff9b::/96, 2002::/16), and an entry inside one must embed an IPv4 prefix of /8 or longer, unless allowAnySource: true",
  );
  expect(allowFromIssue(["64:ff9b:1::/48"])).toBe(
    "an allowFrom entry overlapping the NAT64 local-use prefix 64:ff9b:1::/48 must be /104 or longer and must not contain it, unless allowAnySource: true",
  );
});

test("applies the embedded IPv4 /8 rule inside translation prefixes", (): void => {
  // Fixed layouts: the embedded IPv4 prefix must be /8 or longer.
  const refused = [
    "64:ff9b::/97",
    "64:ff9b::c000:0/103",
    "::ffff:0:0:0/103",
    "2002::/23",
    "2002:c000::/20",
  ];
  const accepted = [
    "64:ff9b::/104",
    "64:ff9b::c000:200/120",
    "::ffff:0:c000:200/120",
    "::ffff:0:0:0/104",
    "2002::/24",
    "2002:c000:200::/40",
    "2002:c000:200::/64",
  ];
  for (const cidr of refused) {
    expect(acceptsAllowFrom(cidr)).toBe(false);
    expect(acceptsAllowFrom(cidr, true)).toBe(true);
  }
  for (const cidr of accepted) expect(acceptsAllowFrom(cidr)).toBe(true);
  // Local-use NAT64 has no fixed layout: below /104 an entry may hold a whole
  // longer NAT64 prefix, so it is refused.
  for (const cidr of ["64:ff9b:1::/56", "64:ff9b:1::/96", "64:ff9b:1::/103"]) {
    expect(acceptsAllowFrom(cidr)).toBe(false);
    expect(acceptsAllowFrom(cidr, true)).toBe(true);
  }
  for (const cidr of ["64:ff9b:1::/104", "64:ff9b:1::c000:200/128"]) {
    expect(acceptsAllowFrom(cidr)).toBe(true);
  }
});

test("refuses broad Teredo allowFrom entries", (): void => {
  // 2001::/32 itself, a prefix containing it, and entries inside it shorter
  // than /104 (the client IPv4 is the low 32 bits).
  for (const cidr of ["2001::/32", "2001::/16", "2001:0:c000:200::/64", "2001:0:c000:200::/103"]) {
    expect(acceptsAllowFrom(cidr)).toBe(false);
    expect(acceptsAllowFrom(cidr, true)).toBe(true);
  }
  for (const cidr of ["2001:0:c000:200::/104", "2001:0:c000:200::/128"]) {
    expect(acceptsAllowFrom(cidr)).toBe(true);
  }
  // 2001:db8::/32 (documentation) is outside 2001:0000::/32, so not Teredo.
  expect(acceptsAllowFrom("2001:db8::/32")).toBe(true);
  // 2000::/15 contains 2001::/32 although its own leading bits differ from it.
  for (const cidr of ["2001::/32", "2001::/16", "2000::/15", "2001:0:c000:200::/103"]) {
    expect(allowFromIssue([cidr])).toBe(
      "an allowFrom entry overlapping the Teredo prefix 2001::/32 must be /104 or longer and must not contain it, unless allowAnySource: true",
    );
  }
});

test("does not count Teredo entries toward IPv4 coverage", (): void => {
  // The client IPv4 is obfuscated, so Teredo entries map to no IPv4 range.
  expect(lanAllowFromCoversAllIpv4(["2001::/32"])).toBe(false);
  expect(lanAllowFromCoversAllIpv4(["0.0.0.0/1", "2001::/33"])).toBe(false);
});

test("counts fixed-layout translation entries toward IPv4 coverage", (): void => {
  expect(lanAllowFromCoversAllIpv4(["0.0.0.0/1", "64:ff9b::8000:0/97"])).toBe(true);
  expect(lanAllowFromCoversAllIpv4(["0.0.0.0/1", "2002:8000::/17"])).toBe(true);
  expect(lanAllowFromCoversAllIpv4(["::ffff:0:0:0/97", "::ffff:0:8000:0/97"])).toBe(true);
  expect(lanAllowFromCoversAllIpv4(["2002::/16"])).toBe(true);
  expect(lanAllowFromCoversAllIpv4(["0:0:0:0:fffe::/79"])).toBe(true);
  expect(lanAllowFromCoversAllIpv4(["0.0.0.0/1", "2002:8000::/18"])).toBe(false);
});

test("lanAllowFromCoversAllIpv4 sees a single uncovered address", (): void => {
  // 2^k/(32-k) for k = 0..31 covers every IPv4 address except 0.0.0.0.
  const allButZero = Array.from({ length: 32 }, (_, k) => {
    const value = 2 ** k;
    const octets = [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    return `${octets.join(".")}/${String(32 - k)}`;
  });
  expect(allButZero[0]).toBe("0.0.0.1/32");
  expect(allButZero[31]).toBe("128.0.0.0/1");
  expect(lanAllowFromCoversAllIpv4(allButZero)).toBe(false);
  expect(lanAllowFromCoversAllIpv4([...allButZero, "0.0.0.0/32"])).toBe(true);
  // A one-address gap in the middle: 192.0.2.0 is left out.
  expect(
    lanAllowFromCoversAllIpv4([
      "0.0.0.0/1",
      "128.0.0.0/2",
      "192.0.0.0/23",
      "192.0.2.1/32",
      "192.0.2.2/31",
      "192.0.2.4/30",
      "192.0.2.8/29",
      "192.0.2.16/28",
      "192.0.2.32/27",
      "192.0.2.64/26",
      "192.0.2.128/25",
      "192.0.3.0/24",
      "192.0.4.0/22",
      "192.0.8.0/21",
      "192.0.16.0/20",
      "192.0.32.0/19",
      "192.0.64.0/18",
      "192.0.128.0/17",
      "192.1.0.0/16",
      "192.2.0.0/15",
      "192.4.0.0/14",
      "192.8.0.0/13",
      "192.16.0.0/12",
      "192.32.0.0/11",
      "192.64.0.0/10",
      "192.128.0.0/9",
      "193.0.0.0/8",
      "194.0.0.0/7",
      "196.0.0.0/6",
      "200.0.0.0/5",
      "208.0.0.0/4",
      "224.0.0.0/3",
    ]),
  ).toBe(false);
});

test("refuses an allowFrom list that together covers all of IPv4", (): void => {
  expect(lanAllowFromCoversAllIpv4(["0.0.0.0/1", "128.0.0.0/1"])).toBe(true);
  expect(lanAllowFromCoversAllIpv4(["128.0.0.0/1", "::ffff:0.0.0.0/97"])).toBe(true);
  expect(lanAllowFromCoversAllIpv4(["::ffff:0:0/96"])).toBe(true);
  expect(lanAllowFromCoversAllIpv4(["0.0.0.0/1", "128.0.0.0/2"])).toBe(false);
  expect(lanAllowFromCoversAllIpv4(["0.0.0.0/2", "128.0.0.0/1"])).toBe(false);
  expect(lanAllowFromCoversAllIpv4(["192.0.2.0/24", "2001:db8::/32"])).toBe(false);

  const parsed = ManagedGatewayLanConfigSchema.safeParse(
    rawConfig({ allowFrom: ["0.0.0.0/1", "128.0.0.0/1"] }),
  );
  expect(parsed.success).toBe(false);
  const listIssue = parsed.error?.issues.find(
    (issue) => issue.path.length === 1 && issue.path[0] === "allowFrom",
  );
  expect(listIssue?.message).toBe(
    "allowFrom entries that together cover all of IPv4 require allowAnySource: true",
  );
  expect(
    ManagedGatewayLanConfigSchema.safeParse(
      rawConfig({ allowFrom: ["0.0.0.0/1", "128.0.0.0/1"], allowAnySource: true }),
    ).success,
  ).toBe(true);
});

test("requires allowFrom entries to be network addresses", (): void => {
  for (const allowFrom of [["192.0.2.1/24"], ["2001:db8::1/32"], ["0.0.0.1/0"]]) {
    expect(
      readManagedGatewayLanConfig(writeRaw({ allowFrom, allowAnySource: true }), DEPS).ok,
    ).toBe(false);
  }
  for (const allowFrom of [["192.0.2.0/24"], ["2001:db8::/32"], ["192.0.2.1/32"]]) {
    expect(readManagedGatewayLanConfig(writeRaw({ allowFrom }), DEPS).ok).toBe(true);
  }
});

test("refuses duplicate client ids and duplicate token hashes", (): void => {
  const dupId = readManagedGatewayLanConfig(
    writeRaw({
      clients: [
        {
          id: "client-a",
          tokenHash: HASH_A,
          models: ["alias-a"],
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "client-a",
          tokenHash: HASH_B,
          models: ["alias-a"],
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    DEPS,
  );
  expect(dupId.ok).toBe(false);
  const dupHash = readManagedGatewayLanConfig(
    writeRaw({
      clients: [
        {
          id: "client-a",
          tokenHash: HASH_A,
          models: ["alias-a"],
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "client-b",
          tokenHash: HASH_A,
          models: ["alias-a"],
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    DEPS,
  );
  expect(dupHash.ok).toBe(false);
});

test("refuses duplicate routes, models and activateModels entries", (): void => {
  const cases: Record<string, unknown>[] = [
    { models: ["alias-a", "alias-a"] },
    { activateModels: ["alias-a", "alias-a"] },
    { routes: ["models", "models"] },
  ];
  for (const overrides of cases) {
    const result = readManagedGatewayLanConfig(
      writeRaw({
        clients: [
          {
            id: "client-a",
            tokenHash: HASH_A,
            models: ["alias-a"],
            routes: ["models"],
            maxInFlight: 1,
            createdAt: "2026-01-01T00:00:00Z",
            ...overrides,
          },
        ],
      }),
      DEPS,
    );
    expect(result.ok).toBe(false);
  }
});

test("requires an aliasCaps entry for every allowed alias", (): void => {
  const result = readManagedGatewayLanConfig(
    writeRaw({
      clients: [
        {
          id: "client-a",
          tokenHash: HASH_A,
          models: ["alias-a", "alias-b"],
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    DEPS,
  );
  expect(result.ok).toBe(false);
});

test("prototype property names do not satisfy aliasCaps coverage", (): void => {
  for (const model of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
    const deps = {
      otherCredentialHashes: DEPS.otherCredentialHashes,
      bindingAliases: [...DEPS.bindingAliases, model],
    };
    const missing = readManagedGatewayLanConfig(
      writeRaw({
        clients: [
          {
            id: "client-a",
            tokenHash: HASH_A,
            models: [model],
            routes: ["models"],
            maxInFlight: 1,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
      deps,
    );
    expect(missing.ok).toBe(false);
    const owned = readManagedGatewayLanConfig(
      writeRaw({
        aliasCaps: { [model]: 1 },
        clients: [
          {
            id: "client-a",
            tokenHash: HASH_A,
            models: [model],
            routes: ["models"],
            maxInFlight: 1,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
      deps,
    );
    expect(owned.ok).toBe(true);
  }
});

test("parsed aliasCaps has a null prototype and lookupAliasCap reads own keys only", (): void => {
  const result = readManagedGatewayLanConfig(writeRaw(), DEPS);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(Object.getPrototypeOf(result.config.aliasCaps)).toBeNull();
  expect(lookupAliasCap(result.config.aliasCaps, "alias-a")).toBe(2);
  const plain: Record<string, number> = { "alias-a": 1 };
  for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "alias-b"]) {
    expect(lookupAliasCap(result.config.aliasCaps, name)).toBeUndefined();
    expect(lookupAliasCap(plain, name)).toBeUndefined();
  }
});

test("requires every allowed alias to be a mapped binding", (): void => {
  const result = readManagedGatewayLanConfig(
    writeRaw({
      aliasCaps: { "alias-a": 1, "alias-z": 1 },
      clients: [
        {
          id: "client-a",
          tokenHash: HASH_A,
          models: ["alias-a", "alias-z"],
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    DEPS,
  );
  expect(result.ok).toBe(false);
});

test("refuses an alias cap above maxInFlightTotal", (): void => {
  const result = readManagedGatewayLanConfig(
    writeRaw({ maxInFlightTotal: 2, aliasCaps: { "alias-a": 3 } }),
    DEPS,
  );
  expect(result.ok).toBe(false);
  expect(
    readManagedGatewayLanConfig(
      writeRaw({ maxInFlightTotal: 2, aliasCaps: { "alias-a": 2 } }),
      DEPS,
    ).ok,
  ).toBe(true);
});

test("requires activateModels to be a subset of client.models", (): void => {
  const bad = readManagedGatewayLanConfig(
    writeRaw({
      clients: [
        {
          id: "client-a",
          tokenHash: HASH_A,
          models: ["alias-a"],
          activateModels: ["alias-b"],
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    DEPS,
  );
  expect(bad.ok).toBe(false);
  const good = readManagedGatewayLanConfig(
    writeRaw({
      clients: [
        {
          id: "client-a",
          tokenHash: HASH_A,
          models: ["alias-a", "alias-b"],
          activateModels: ["alias-a"],
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      aliasCaps: { "alias-a": 1, "alias-b": 1 },
    }),
    DEPS,
  );
  expect(good.ok).toBe(true);
  if (good.ok) expect(good.config.clients[0]?.activateModels).toEqual(["alias-a"]);
});

test("bounds idleRevertMs to 60 s .. 24 h and defaults to none", (): void => {
  for (const idleRevertMs of [59_999, 86_400_001, 0, -1]) {
    const result = readManagedGatewayLanConfig(
      writeRaw({
        clients: [
          {
            id: "client-a",
            tokenHash: HASH_A,
            models: ["alias-a"],
            idleRevertMs,
            routes: ["models"],
            maxInFlight: 1,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
      DEPS,
    );
    expect(result.ok).toBe(false);
  }
  const good = readManagedGatewayLanConfig(
    writeRaw({
      clients: [
        {
          id: "client-a",
          tokenHash: HASH_A,
          models: ["alias-a"],
          idleRevertMs: 600_000,
          routes: ["models"],
          maxInFlight: 1,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    DEPS,
  );
  expect(good.ok).toBe(true);
  if (good.ok) expect(good.config.clients[0]?.idleRevertMs).toBe(600_000);
  const absent = readManagedGatewayLanConfig(writeRaw(), DEPS);
  expect(absent.ok && absent.config.clients[0]?.idleRevertMs).toBeUndefined();
});

test("refuses a token hash that collides with another credential without echoing it", (): void => {
  const path = writeRaw({
    clients: [
      {
        id: "client-a",
        tokenHash: HASH_B,
        models: ["alias-a"],
        routes: ["models"],
        maxInFlight: 1,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  });
  const result = readManagedGatewayLanConfig(path, {
    otherCredentialHashes: [HASH_B],
    bindingAliases: DEPS.bindingAliases,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe("lan_credential_collision");
    expect(result.detail.includes(HASH_B)).toBe(false);
    expect(result.detail.includes(HASH_A)).toBe(false);
  }
  const clean = readManagedGatewayLanConfig(path, {
    otherCredentialHashes: ["c".repeat(64)],
    bindingAliases: DEPS.bindingAliases,
  });
  expect(clean.ok).toBe(true);
});

test("redacts any 64-hex run echoed by schema errors", (): void => {
  const echoedHash = "d".repeat(64);
  writeFileSync(configPath(), JSON.stringify({ ...rawConfig(), [echoedHash]: true }));
  const result = readManagedGatewayLanConfig(configPath(), DEPS);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.detail.includes(echoedHash)).toBe(false);
    expect(result.detail).toContain("[redacted]");
  }
});

test("refuses a config file that is a symlink", (): void => {
  const real = join(dir, "real-lan.json");
  writeFileSync(real, JSON.stringify(rawConfig()));
  const link = configPath();
  symlinkSync(real, link);
  const result = readManagedGatewayLanConfig(link, DEPS);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe("lan_config_unreadable");
});

test("refuses a group- or world-writable config file", (): void => {
  const path = writeRaw();
  chmodSync(path, 0o664);
  expect(readManagedGatewayLanConfig(path, DEPS).ok).toBe(false);
  chmodSync(path, 0o606);
  expect(readManagedGatewayLanConfig(path, DEPS).ok).toBe(false);
  chmodSync(path, 0o600);
  expect(readManagedGatewayLanConfig(path, DEPS).ok).toBe(true);
});

test("refuses a group- or world-writable cert or a key that is not exactly 0600", (): void => {
  chmodSync(certFile, 0o644);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(true);
  chmodSync(certFile, 0o664);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(false);
  chmodSync(certFile, 0o644);
  for (const mode of [0o640, 0o400, 0o644, 0o604]) {
    chmodSync(keyFile, mode);
    expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(false);
  }
  chmodSync(keyFile, 0o600);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(true);
});

test("refuses symlinked TLS cert and key files", (): void => {
  const realCert = join(dir, "real-cert.pem");
  writeFileSync(realCert, "cert\n", { mode: 0o644 });
  chmodSync(realCert, 0o644);
  unlinkSync(certFile);
  symlinkSync(realCert, certFile);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(false);
  unlinkSync(certFile);
  writeFileSync(certFile, "cert\n", { mode: 0o644 });
  chmodSync(certFile, 0o644);

  const realKey = join(dir, "real-key.pem");
  writeFileSync(realKey, "key\n", { mode: 0o600 });
  chmodSync(realKey, 0o600);
  unlinkSync(keyFile);
  symlinkSync(realKey, keyFile);
  const result = readManagedGatewayLanConfig(writeRaw(), DEPS);
  expect(result.ok).toBe(false);
});

test("refuses an oversize config file", (): void => {
  writeFileSync(configPath(), `${JSON.stringify(rawConfig())}${" ".repeat(1024 * 1024)}`);
  const result = readManagedGatewayLanConfig(configPath(), DEPS);
  expect(result.ok).toBe(false);
});

test("refuses an oversize TLS certificate file", (): void => {
  writeFileSync(certFile, "c".repeat(1024 * 1024 + 1));
  const result = readManagedGatewayLanConfig(writeRaw(), DEPS);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe("lan_config_unsafe");
});

test("the owner check rejects a different uid and is skipped when no uid exists", (): void => {
  expect(lanFileHasUnsafeOwnerOrMode({ uid: 1000, mode: 0o600 }, 1001)).toBe(true);
  expect(lanFileHasUnsafeOwnerOrMode({ uid: 1000, mode: 0o600 }, 1000)).toBe(false);
  expect(lanFileHasUnsafeOwnerOrMode({ uid: 1000, mode: 0o600 }, undefined)).toBe(false);
  expect(lanFileHasUnsafeOwnerOrMode({ uid: 1000, mode: 0o602 }, undefined)).toBe(true);
  expect(lanFileHasUnsafeOwnerOrMode({ uid: 1000, mode: 0o620 }, 1000)).toBe(true);
  expect(lanFileHasUnsafeOwnerOrMode({ uid: 1000, mode: 0o644 }, 1000)).toBe(false);
});

test("never throws on garbage input", (): void => {
  const path = configPath();
  for (const body of ["not json", "", "[]", "null", '{"schemaVersion":2}', "{}"]) {
    writeFileSync(path, body);
    const result = readManagedGatewayLanConfig(path, DEPS);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(typeof result.detail).toBe("string");
  }
  const missing = readManagedGatewayLanConfig(join(dir, "absent.json"), DEPS);
  expect(missing.ok).toBe(false);
  const directory = readManagedGatewayLanConfig(dir, DEPS);
  expect(directory.ok).toBe(false);
});

test("writes the config atomically at mode 0600, replacing a wider-mode file", (): void => {
  const path = configPath();
  writeFileSync(path, "stale\n", { mode: 0o644 });
  chmodSync(path, 0o644);
  const config = ManagedGatewayLanConfigSchema.parse(rawConfig());
  writeManagedGatewayLanConfig(path, config);
  const round = JSON.parse(readFileSync(path, "utf8")) as ManagedGatewayLanConfig;
  expect(round.listen).toBe("127.0.0.1");
  expect(round.clients[0]?.id).toBe("client-a");
  const tmpEntries = readdirSync(dir, { withFileTypes: true }).filter((entry) =>
    entry.name.includes(".tmp-"),
  );
  expect(tmpEntries).toEqual([]);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  const result = readManagedGatewayLanConfig(path, DEPS);
  expect(result.ok).toBe(true);
});

test("the writer never follows a planted symlink at its tmp path", (): void => {
  const path = configPath();
  const victim = join(dir, "victim.json");
  writeFileSync(victim, "victim\n");
  const tmp = join(dir, `.lan.json.tmp-${String(process.pid)}-planted`);
  symlinkSync(victim, tmp);
  const config = ManagedGatewayLanConfigSchema.parse(rawConfig());
  expect(() => {
    writeManagedGatewayLanConfig(path, config, { randomSuffix: () => "planted" });
  }).toThrow();
  expect(readFileSync(victim, "utf8")).toBe("victim\n");
  expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
});

test("the writer creates its tmp file exclusively and never reuses a planted one", (): void => {
  const path = configPath();
  const config = ManagedGatewayLanConfigSchema.parse(rawConfig());

  const plantedTmp = join(dir, `.lan.json.tmp-${String(process.pid)}-plantedfile`);
  writeFileSync(plantedTmp, "planted\n", { mode: 0o600 });
  expect(() => {
    writeManagedGatewayLanConfig(path, config, { randomSuffix: () => "plantedfile" });
  }).toThrow();
  expect(readFileSync(plantedTmp, "utf8")).toBe("planted\n");

  const victim = join(dir, "victim.json");
  writeFileSync(victim, "victim\n", { mode: 0o600 });
  const linkedTmp = join(dir, `.lan.json.tmp-${String(process.pid)}-plantedlink`);
  linkSync(victim, linkedTmp);
  expect(() => {
    writeManagedGatewayLanConfig(path, config, { randomSuffix: () => "plantedlink" });
  }).toThrow();
  expect(readFileSync(victim, "utf8")).toBe("victim\n");
  expect(readFileSync(linkedTmp, "utf8")).toBe("victim\n");
  expect(lstatSync(victim).nlink).toBe(2);
  expect(() => lstatSync(path)).toThrow();
});

test("the reader returns the bytes of the checked descriptor, not a swapped path", (): void => {
  const path = writeRaw();
  const swapped = join(dir, "swapped-lan.json");
  writeFileSync(swapped, JSON.stringify(rawConfig({ port: 8444 })), { mode: 0o600 });
  chmodSync(swapped, 0o600);
  let hookPath: string | undefined;
  const result = readManagedGatewayLanConfig(path, DEPS, {
    onCheckedOpen: (opened) => {
      hookPath = opened;
      renameSync(opened, join(dir, "moved-lan.json"));
      renameSync(swapped, opened);
    },
  });
  expect(hookPath).toBe(path);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ port: 8444 });
  if (result.ok) {
    expect(result.config.port).toBe(8443);
  } else {
    expect(result.code).toBe("lan_config_unreadable");
  }
});

test("the writer creates the tmp file at mode 0600 before rename", (): void => {
  const path = configPath();
  let observedMode: number | undefined;
  let observedPath: string | undefined;
  writeManagedGatewayLanConfig(path, ManagedGatewayLanConfigSchema.parse(rawConfig()), {
    randomSuffix: () => "modeprobe",
    onTmpFileOpen: (tmp, fd) => {
      observedPath = tmp;
      observedMode = fstatSync(fd).mode & 0o777;
    },
  });
  expect(observedPath).toBe(join(dir, `.lan.json.tmp-${String(process.pid)}-modeprobe`));
  expect(observedMode).toBe(0o600);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
});

test("replacing the config changes its inode", (): void => {
  const path = configPath();
  const config = ManagedGatewayLanConfigSchema.parse(rawConfig());
  writeManagedGatewayLanConfig(path, config);
  const first = lstatSync(path).ino;
  writeManagedGatewayLanConfig(path, config);
  const second = lstatSync(path).ino;
  expect(second).not.toBe(first);
});

test("the writer creates missing parent directories and refuses invalid configs", (): void => {
  const path = join(dir, "nested", "deep", "lan.json");
  writeManagedGatewayLanConfig(path, ManagedGatewayLanConfigSchema.parse(rawConfig()));
  expect(readManagedGatewayLanConfig(path, DEPS).ok).toBe(true);
  const refused = join(dir, "refused", "lan.json");
  expect(() => {
    writeManagedGatewayLanConfig(refused, {
      ...rawConfig(),
      schemaVersion: 2,
    } as unknown as ManagedGatewayLanConfig);
  }).toThrow();
  expect(readManagedGatewayLanConfig(refused, DEPS).ok).toBe(false);
});

test("the cache serves the cached result while the file is unchanged", (): void => {
  const path = writeRaw();
  const cache = createLanConfigCache(path, DEPS);
  const first = cache.read();
  const second = cache.read();
  expect(first.ok).toBe(true);
  expect(second).toBe(first);
});

test("the cache re-reads when the file changes and fails closed on an invalid re-read", (): void => {
  const path = writeRaw();
  const cache = createLanConfigCache(path, DEPS);
  expect(cache.read().ok).toBe(true);
  writeFileSync(path, JSON.stringify(rawConfig({ listen: "gateway.example" })));
  const invalid = cache.read();
  expect(invalid.ok).toBe(false);
  if (!invalid.ok) expect(invalid.code).toBe("lan_config_invalid");
  writeFileSync(path, JSON.stringify(rawConfig()));
  expect(cache.read().ok).toBe(true);
  rmSync(path);
  const missing = cache.read();
  expect(missing.ok).toBe(false);
  if (!missing.ok) expect(missing.code).toBe("lan_config_invalid");
});

test("the cache normalizes an unsafe reload to lan_config_invalid", (): void => {
  const path = writeRaw();
  const cache = createLanConfigCache(path, DEPS);
  expect(cache.read().ok).toBe(true);
  chmodSync(path, 0o664);
  const invalid = cache.read();
  expect(invalid.ok).toBe(false);
  if (!invalid.ok) expect(invalid.code).toBe("lan_config_invalid");
  chmodSync(path, 0o600);
  expect(cache.read().ok).toBe(true);
  const real = join(dir, "real-lan.json");
  renameSync(path, real);
  symlinkSync(real, path);
  const symlinked = cache.read();
  expect(symlinked.ok).toBe(false);
  if (!symlinked.ok) expect(symlinked.code).toBe("lan_config_invalid");
});

test("the cache picks up a same-size in-place edit when only mtime changes", (): void => {
  const path = writeRaw();
  const cache = createLanConfigCache(path, DEPS);
  expect(cache.read().ok).toBe(true);
  const before = lstatSync(path);
  const body = readFileSync(path, "utf8");
  const replacement = body.replace('"port":8443', '"port":8444');
  expect(replacement).not.toBe(body);
  expect(replacement.length).toBe(body.length);
  writeFileSync(path, replacement);
  utimesSync(path, before.atimeMs / 1000, (before.mtimeMs + 2000) / 1000);
  const after = lstatSync(path);
  expect(after.ino).toBe(before.ino);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs);
  const result = cache.read();
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.config.port).toBe(8444);
});

test("the cache picks up an atomic rename of a same-size inode", (): void => {
  const path = writeRaw();
  const cache = createLanConfigCache(path, DEPS);
  expect(cache.read().ok).toBe(true);
  const before = lstatSync(path);
  const body = readFileSync(path, "utf8");
  const replacement = body.replace('"port":8443', '"port":8444');
  expect(replacement.length).toBe(body.length);
  const replacementPath = join(dir, "replacement-lan.json");
  writeFileSync(replacementPath, replacement, { mode: 0o600 });
  chmodSync(replacementPath, 0o600);
  utimesSync(replacementPath, before.atimeMs / 1000, before.mtimeMs / 1000);
  renameSync(replacementPath, path);
  const after = lstatSync(path);
  expect(after.ino).not.toBe(before.ino);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  const result = cache.read();
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.config.port).toBe(8444);
});

test("the cache picks up an in-place edit when only size changes", (): void => {
  const path = writeRaw();
  const cache = createLanConfigCache(path, DEPS);
  expect(cache.read().ok).toBe(true);
  const before = lstatSync(path);
  const body = readFileSync(path, "utf8");
  const replacement = body.replace('"port":8443', '"port":10000');
  expect(replacement.length).not.toBe(body.length);
  writeFileSync(path, replacement);
  utimesSync(path, before.atimeMs / 1000, before.mtimeMs / 1000);
  const after = lstatSync(path);
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(after.size).not.toBe(before.size);
  const result = cache.read();
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.config.port).toBe(10000);
});

test("the cache stamp comparison includes dev, ino, mtimeMs, size, mode and uid", (): void => {
  const base = { dev: 1, ino: 2, mtimeMs: 3, size: 4, mode: 0o100600, uid: 5 };
  expect(lanConfigFileStampsEqual(base, { ...base })).toBe(true);
  expect(lanConfigFileStampsEqual(base, { ...base, dev: 9 })).toBe(false);
  expect(lanConfigFileStampsEqual(base, { ...base, ino: 9 })).toBe(false);
  expect(lanConfigFileStampsEqual(base, { ...base, mtimeMs: 9 })).toBe(false);
  expect(lanConfigFileStampsEqual(base, { ...base, size: 9 })).toBe(false);
  expect(lanConfigFileStampsEqual(base, { ...base, mode: 0o100664 })).toBe(false);
  expect(lanConfigFileStampsEqual(base, { ...base, uid: 9 })).toBe(false);
});

test("the cache flags plaintext configs on every read", (): void => {
  const path = writeRaw({ tls: { plaintext: true } });
  const cache = createLanConfigCache(path, DEPS);
  const result = cache.read();
  expect(result.ok).toBe(true);
  expect(result.ok && result.plaintextWarning).toBe(true);
});
