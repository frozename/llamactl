import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createLanConfigCache,
  type ManagedGatewayLanConfig,
  ManagedGatewayLanConfigSchema,
  readManagedGatewayLanConfig,
  writeManagedGatewayLanConfig,
} from "../src/config/managed-gateway-lan-config.js";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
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
  for (const listen of ["127.0.0.1", "::1", "192.0.2.7", "fd00::7"]) {
    const path = writeRaw({ listen });
    const result = readManagedGatewayLanConfig(path, DEPS);
    expect(result.ok).toBe(true);
  }
});

test("refuses wildcard binds unless allowWildcard is set", (): void => {
  for (const listen of ["0.0.0.0", "::"]) {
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

test("refuses ports that collide with llamactl reserved ports", (): void => {
  for (const port of [7944, 7947, 7843, 17951, 17953, 17967]) {
    const result = readManagedGatewayLanConfig(writeRaw({ port }), DEPS);
    expect(result.ok).toBe(false);
  }
  expect(readManagedGatewayLanConfig(writeRaw({ port: 7945 }), DEPS).ok).toBe(true);
  expect(readManagedGatewayLanConfig(writeRaw({ port: 80 }), DEPS).ok).toBe(false);
});

test("requires every allowFrom entry to be a valid CIDR", (): void => {
  for (const allowFrom of [["10.0.0.1"], ["gateway.example/24"], ["192.0.2.0/33"], []]) {
    const result = readManagedGatewayLanConfig(writeRaw({ allowFrom }), DEPS);
    expect(result.ok).toBe(false);
  }
  expect(readManagedGatewayLanConfig(writeRaw({ allowFrom: ["fd00::/8"] }), DEPS).ok).toBe(true);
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

test("bounds idleRevertMs to 60 s .. 100 days and defaults to none", (): void => {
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

test("refuses a group- or world-writable cert or a key that is not 0600", (): void => {
  chmodSync(certFile, 0o644);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(true);
  chmodSync(certFile, 0o664);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(false);
  chmodSync(certFile, 0o644);
  chmodSync(keyFile, 0o644);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(false);
  chmodSync(keyFile, 0o604);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(false);
  chmodSync(keyFile, 0o600);
  expect(readManagedGatewayLanConfig(writeRaw(), DEPS).ok).toBe(true);
});

test("refuses a symlinked TLS key file", (): void => {
  const realKey = join(dir, "real-key.pem");
  writeFileSync(realKey, "key\n", { mode: 0o600 });
  chmodSync(realKey, 0o600);
  unlinkSync(keyFile);
  symlinkSync(realKey, keyFile);
  const result = readManagedGatewayLanConfig(writeRaw(), DEPS);
  expect(result.ok).toBe(false);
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

test("the cache flags plaintext configs on every read", (): void => {
  const path = writeRaw({ tls: { plaintext: true } });
  const cache = createLanConfigCache(path, DEPS);
  const result = cache.read();
  expect(result.ok).toBe(true);
  expect(result.ok && result.plaintextWarning).toBe(true);
});
