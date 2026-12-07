import { afterEach, beforeEach, describe, expect, test } from "bun:test";
// Part of #335: pin bootstrap-token lookup, expiry boundary, precedence and listing edges.
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import {
  consumeBootstrapToken,
  defaultBootstrapTokensDir,
  findBootstrapTokenByPlaintext,
  generateBootstrapToken,
  listBootstrapTokens,
  loadBootstrapToken,
  pruneBootstrapTokens,
} from "../src/config/bootstrap-tokens.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const T = new Date("2026-04-18T12:00:00Z");

function sha(t: string): string {
  return createHash("sha256").update(t, "utf8").digest("hex");
}

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-bootstrap-token-edges-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeRecord(name: string, record: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), stringify(record), "utf8");
}

// A schema-valid, already-expired and used record: only the `.yaml` filter keeps
// listing and prune from picking it up when it sits in a non-.yaml file.
function expiredUsedRecord(nodeName: string): Record<string, unknown> {
  return {
    apiVersion: "llamactl/v1",
    kind: "BootstrapToken",
    nodeName,
    tokenHash: sha(nodeName),
    centralUrl: "https://c.lan",
    createdAt: new Date(T.getTime() - 7_200_000).toISOString(),
    expiresAt: new Date(T.getTime() - 3_600_000).toISOString(),
    used: true,
    usedAt: new Date(T.getTime() - 5_400_000).toISOString(),
  };
}

describe("E1: hash-prefix collision does not resolve", () => {
  test("forged file with same 8-char prefix but wrong tokenHash is not-found and untouched", () => {
    const plaintext = "collision-probe";
    const h = sha(plaintext);
    const forged = h.slice(0, 63) + (h[63] === "0" ? "1" : "0");
    const path = join(dir, `${h.slice(0, 8)}.yaml`);
    writeRecord(`${h.slice(0, 8)}.yaml`, {
      apiVersion: "llamactl/v1",
      kind: "BootstrapToken",
      nodeName: "forged",
      tokenHash: forged,
      centralUrl: "https://c.lan",
      createdAt: T.toISOString(),
      expiresAt: new Date(T.getTime() + 3_600_000).toISOString(),
      used: false,
    });

    const before = readFileSync(path, "utf8");
    expect(findBootstrapTokenByPlaintext(plaintext, dir)).toBeNull();
    const result = consumeBootstrapToken(plaintext, { dir, now: () => T });
    expect(result).toEqual({ ok: false, reason: "not-found" });
    expect(loadBootstrapToken(path).used).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});

describe("E2: malformed file at the token's path", () => {
  test("schema-invalid record yields not-found without throwing", () => {
    const plaintext = "malformed-probe";
    writeRecord(`${sha(plaintext).slice(0, 8)}.yaml`, {
      kind: "BootstrapToken",
      tokenHash: "nope",
    });
    expect(findBootstrapTokenByPlaintext(plaintext, dir)).toBeNull();
    expect(consumeBootstrapToken(plaintext, { dir, now: () => T })).toEqual({
      ok: false,
      reason: "not-found",
    });
  });
});

describe("E3: exact expiry boundary", () => {
  test("consume at expiresAt succeeds; one ms later it is expired", () => {
    const { token, record } = generateBootstrapToken({
      nodeName: "edge",
      centralUrl: "https://c.lan",
      ttlMs: 60_000,
      dir,
      now: () => T,
    });
    const atBoundary = new Date(T.getTime() + 60_000);
    const result = consumeBootstrapToken(token, { dir, now: () => atBoundary });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.record.usedAt).toBe(atBoundary.toISOString());
      expect(result.record.expiresAt).toBe(record.expiresAt);
    }

    const other = generateBootstrapToken({
      nodeName: "edge2",
      centralUrl: "https://c.lan",
      ttlMs: 60_000,
      dir,
      now: () => T,
    });
    const late = new Date(T.getTime() + 60_001);
    const expired = consumeBootstrapToken(other.token, { dir, now: () => late });
    expect(expired).toEqual({ ok: false, reason: "expired" });
  });
});

describe("E4: precedence of already-used over expired", () => {
  test("used token consumed later reports already-used, not expired", () => {
    const { token } = generateBootstrapToken({
      nodeName: "prio",
      centralUrl: "https://c.lan",
      ttlMs: 1_000,
      dir,
      now: () => T,
    });
    expect(consumeBootstrapToken(token, { dir, now: () => T }).ok).toBe(true);
    const later = new Date(T.getTime() + 3_600_000);
    expect(consumeBootstrapToken(token, { dir, now: () => later })).toEqual({
      ok: false,
      reason: "already-used",
    });
  });
});

describe("E5: default TTL is 15 minutes", () => {
  test("generate without ttlMs stamps 15-minute expiry", () => {
    const { record } = generateBootstrapToken({
      nodeName: "default-ttl",
      centralUrl: "https://c.lan",
      dir,
      now: () => T,
    });
    expect(record.createdAt).toBe(T.toISOString());
    expect(record.expiresAt).toBe(new Date(T.getTime() + 15 * 60_000).toISOString());
  });
});

describe("E6: prune boundary and skipped files", () => {
  test("prune removes only expired .yaml tokens and leaves junk and non-.yaml records alone", () => {
    const a = generateBootstrapToken({
      nodeName: "keep",
      centralUrl: "https://c.lan",
      ttlMs: 60_000,
      dir,
      now: () => T,
    });
    const b = generateBootstrapToken({
      nodeName: "drop",
      centralUrl: "https://c.lan",
      ttlMs: 1,
      dir,
      now: () => T,
    });
    writeRecord("junk.yaml", { not: ["valid"] });
    writeRecord("notes.txt", expiredUsedRecord("not-a-yaml-file"));

    const later = new Date(T.getTime() + 60_000);
    const removed = pruneBootstrapTokens({ dir, now: () => later });
    expect(removed).toBe(1);
    expect(existsSync(a.path)).toBe(true);
    expect(existsSync(b.path)).toBe(false);
    expect(existsSync(join(dir, "junk.yaml"))).toBe(true);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
  });
});

describe("E7: listing edges", () => {
  test("absent dir lists []; junk and valid non-.yaml records are skipped", () => {
    expect(listBootstrapTokens(join(dir, "absent"))).toEqual([]);
    const { token, path } = generateBootstrapToken({
      nodeName: "listed",
      centralUrl: "https://c.lan",
      dir,
      now: () => T,
    });
    writeRecord("junk.yaml", { not: ["valid"] });
    writeRecord("notes.txt", expiredUsedRecord("not-a-yaml-file"));
    const listed = listBootstrapTokens(dir);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.path).toBe(path);
    expect(listed[0]?.record.tokenHash).toBe(sha(token));
  });
});

describe("E8: missing file", () => {
  test("loadBootstrapToken throws with the path in the message", () => {
    const missing = join(dir, "missing.yaml");
    expect(() => loadBootstrapToken(missing)).toThrow(`bootstrap token not found at ${missing}`);
  });
});

describe("E9: missing used field defaults to false", () => {
  test("hand-written record without used is findable and consumable", () => {
    const plaintext = "no-used-field";
    const h = sha(plaintext);
    // yaml.stringify omits undefined keys, so this file truly lacks `used`.
    writeRecord(`${h.slice(0, 8)}.yaml`, {
      apiVersion: "llamactl/v1",
      kind: "BootstrapToken",
      nodeName: "n",
      tokenHash: h,
      centralUrl: "https://c.lan",
      createdAt: T.toISOString(),
      expiresAt: new Date(T.getTime() + 3_600_000).toISOString(),
      used: undefined,
    });

    const found = findBootstrapTokenByPlaintext(plaintext, dir);
    expect(found?.record.used).toBe(false);
    const result = consumeBootstrapToken(plaintext, { dir, now: () => T });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.record.used).toBe(true);
    }
  });
});

describe("E10: defaultBootstrapTokensDir", () => {
  test("appends bootstrap-tokens under the agent dir override", () => {
    expect(defaultBootstrapTokensDir({ LLAMACTL_AGENT_DIR: "/srv/agent" })).toBe(
      join("/srv/agent", "bootstrap-tokens"),
    );
  });
});
