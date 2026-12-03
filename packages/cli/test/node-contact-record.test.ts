// #335 batch 102: direct coverage for the node-contact record boundary.
// The record is both a security boundary (cluster and node names become path
// segments) and an untrusted-input boundary (node ls reads hand-editable JSON),
// so these cases exercise the exported functions with explicit temp dirs only.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  clearNodeContact,
  type NodeContactRecord,
  nodeUnreachable,
  readNodeContact,
  recordNodeAnswered,
  recordNodeFailed,
  sanitizeContactError,
} from "../src/node-contact.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const CLUSTER = "home";
const NODE = "gpu1";
const T1 = "2026-11-05T12:00:00.000Z";
const T2 = "2026-11-05T12:05:00.000Z";
const T3 = "2026-11-05T12:10:00.000Z";

let tmp = "";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-contact-record-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function contactPath(dir: string, cluster: string, node: string): string {
  return join(dir, ".node-contact", cluster, `${node}.json`);
}

function writeRawContact(dir: string, cluster: string, node: string, body: string): void {
  const file = contactPath(dir, cluster, node);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

function writeJsonContact(dir: string, cluster: string, node: string, value: unknown): void {
  writeRawContact(dir, cluster, node, JSON.stringify(value));
}

function workloadsDir(name = "workloads"): string {
  return join(tmp, name);
}

test("name guards accept one-character names and punctuation after the first character", () => {
  const dir = workloadsDir();
  const dottedCluster = "home-1.a_b";
  const dottedNode = "gpu-2.c_d";

  recordNodeAnswered("h", "n", new Date(T1), dir);
  expect(readNodeContact("h", "n", dir)).toEqual({
    cluster: "h",
    node: "n",
    lastSeen: T1,
    lastError: null,
    lastErrorAt: null,
  });

  recordNodeAnswered(dottedCluster, dottedNode, new Date(T2), dir);
  expect(readNodeContact(dottedCluster, dottedNode, dir)).toEqual({
    cluster: dottedCluster,
    node: dottedNode,
    lastSeen: T2,
    lastError: null,
    lastErrorAt: null,
  });
  expect(existsSync(contactPath(dir, dottedCluster, dottedNode))).toBe(true);
});

test("cluster name guards reject empty, leading punctuation, separators and dot segments", () => {
  const invalidNames = [
    "",
    ".",
    "..",
    ".hidden",
    "-leading",
    "_leading",
    "a/b",
    "a\\b",
    "white space",
  ];

  for (const [index, name] of invalidNames.entries()) {
    const dir = workloadsDir(`bad-cluster-${String(index)}`);
    clearNodeContact(name, NODE, dir);
    recordNodeAnswered(name, NODE, new Date(T1), dir);
    recordNodeFailed(name, NODE, "failed", new Date(T2), dir);

    expect(readNodeContact(name, NODE, dir)).toBeNull();
    expect(existsSync(join(dir, ".node-contact"))).toBe(false);
    expect(existsSync(join(dir, `${NODE}.json`))).toBe(false);
  }
});

test("node name guards reject empty, leading punctuation, separators and dot segments", () => {
  const invalidNames = [
    "",
    ".",
    "..",
    ".hidden",
    "-leading",
    "_leading",
    "a/b",
    "a\\b",
    "white space",
  ];

  for (const [index, name] of invalidNames.entries()) {
    const dir = workloadsDir(`bad-node-${String(index)}`);
    clearNodeContact(CLUSTER, name, dir);
    recordNodeAnswered(CLUSTER, name, new Date(T1), dir);
    recordNodeFailed(CLUSTER, name, "failed", new Date(T2), dir);

    expect(readNodeContact(CLUSTER, name, dir)).toBeNull();
    expect(existsSync(join(dir, ".node-contact"))).toBe(false);
  }
});

test("recordNodeAnswered writes the five-field record as two-space json with a trailing newline", () => {
  const dir = workloadsDir();
  const expected: NodeContactRecord = {
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T1,
    lastError: null,
    lastErrorAt: null,
  };

  recordNodeAnswered(CLUSTER, NODE, new Date(T1), dir);

  expect(readFileSync(contactPath(dir, CLUSTER, NODE), "utf8")).toBe(
    `${JSON.stringify(expected, null, 2)}\n`,
  );
  expect(readNodeContact(CLUSTER, NODE, dir)).toEqual(expected);
});

test("answered and failed records overwrite error state while failures preserve lastSeen", () => {
  const dir = workloadsDir();

  recordNodeFailed(CLUSTER, NODE, "first failure", new Date(T1), dir);
  expect(readNodeContact(CLUSTER, NODE, dir)).toEqual({
    cluster: CLUSTER,
    node: NODE,
    lastSeen: null,
    lastError: "first failure",
    lastErrorAt: T1,
  });

  recordNodeAnswered(CLUSTER, NODE, new Date(T2), dir);
  expect(readNodeContact(CLUSTER, NODE, dir)).toEqual({
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T2,
    lastError: null,
    lastErrorAt: null,
  });

  recordNodeFailed(CLUSTER, NODE, "second failure", new Date(T3), dir);
  expect(readNodeContact(CLUSTER, NODE, dir)).toEqual({
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T2,
    lastError: "second failure",
    lastErrorAt: T3,
  });
});

test("readNodeContact returns only the typed fields from a valid record", () => {
  const dir = workloadsDir();
  writeJsonContact(dir, CLUSTER, NODE, {
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T1,
    lastError: "stored failure",
    lastErrorAt: T2,
    extra: "must not survive parsing",
    nested: { also: "dropped" },
  });

  expect(readNodeContact(CLUSTER, NODE, dir)).toEqual({
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T1,
    lastError: "stored failure",
    lastErrorAt: T2,
  });
});

test("readNodeContact rejects malformed json and wrong field shapes without throwing", () => {
  const dir = workloadsDir();
  const valid = {
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T1,
    lastError: null,
    lastErrorAt: T2,
  };
  const missingLastSeen = {
    cluster: CLUSTER,
    node: NODE,
    lastError: null,
    lastErrorAt: T2,
  };
  const missingLastError = {
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T1,
    lastErrorAt: T2,
  };
  const missingLastErrorAt = {
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T1,
    lastError: null,
  };
  const invalidShapes: unknown[] = [
    null,
    [],
    "record",
    {},
    { node: NODE, lastSeen: T1, lastError: null, lastErrorAt: T2 },
    { cluster: CLUSTER, lastSeen: T1, lastError: null, lastErrorAt: T2 },
    missingLastSeen,
    missingLastError,
    missingLastErrorAt,
    { ...valid, cluster: 7 },
    { ...valid, cluster: null },
    { ...valid, node: false },
    { ...valid, node: null },
    { ...valid, lastSeen: 0 },
    { ...valid, lastError: false },
    { ...valid, lastErrorAt: [] },
  ];

  writeRawContact(dir, CLUSTER, NODE, "{not json");
  expect(readNodeContact(CLUSTER, NODE, dir)).toBeNull();

  for (const shape of invalidShapes) {
    writeJsonContact(dir, CLUSTER, NODE, shape);
    expect(readNodeContact(CLUSTER, NODE, dir)).toBeNull();
  }
});

test("contact writes are best-effort when each write step is obstructed", () => {
  const mkdirBlocked = workloadsDir("blocked-mkdir");
  mkdirSync(mkdirBlocked, { recursive: true });
  writeFileSync(join(mkdirBlocked, ".node-contact"), "occupied");

  expect(() => {
    recordNodeAnswered(CLUSTER, NODE, new Date(T1), mkdirBlocked);
  }).not.toThrow();
  expect(() => {
    recordNodeFailed(CLUSTER, NODE, "failed", new Date(T2), mkdirBlocked);
  }).not.toThrow();
  expect(readNodeContact(CLUSTER, NODE, mkdirBlocked)).toBeNull();

  for (const step of ["write", "rename"]) {
    const dir = workloadsDir(`blocked-${step}`);
    const file = contactPath(dir, CLUSTER, NODE);
    mkdirSync(dirname(file), { recursive: true });
    if (step === "write") {
      mkdirSync(`${file}.${String(process.pid)}.tmp`);
    } else {
      mkdirSync(file);
    }

    expect(() => {
      recordNodeAnswered(CLUSTER, NODE, new Date(T1), dir);
    }).not.toThrow();
  }
});

test("clearNodeContact removes a record and a stuck record never throws", () => {
  const dir = workloadsDir();
  const file = contactPath(dir, CLUSTER, NODE);

  recordNodeAnswered(CLUSTER, NODE, new Date(T1), dir);
  expect(existsSync(file)).toBe(true);
  clearNodeContact(CLUSTER, NODE, dir);
  expect(existsSync(file)).toBe(false);

  mkdirSync(file, { recursive: true });
  expect(() => {
    clearNodeContact(CLUSTER, NODE, dir);
  }).not.toThrow();
  expect(existsSync(file)).toBe(true);
});

test("nodeUnreachable keys on lastError nullability rather than truthiness", () => {
  const base: NodeContactRecord = {
    cluster: CLUSTER,
    node: NODE,
    lastSeen: T1,
    lastError: null,
    lastErrorAt: T2,
  };

  expect(nodeUnreachable(null)).toBe(false);
  expect(nodeUnreachable(base)).toBe(false);
  expect(nodeUnreachable({ ...base, lastError: "" })).toBe(true);
  expect(nodeUnreachable({ ...base, lastError: "failed" })).toBe(true);
});

test("sanitizeContactError strips the ansi forms before control and whitespace collapse", () => {
  expect(sanitizeContactError("a\u001b[31mb\u001b]0;title\u0007c\u001bMd")).toBe("abcd");
  expect(sanitizeContactError("a\u0007b\u0085c\n d")).toBe("a b c d");
  expect(sanitizeContactError("https://user:pass@example.test/x Bearer abc123")).toBe(
    "https://example.test/x Bearer [redacted]",
  );
});
