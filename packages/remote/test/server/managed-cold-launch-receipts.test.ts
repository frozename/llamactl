// Part of #335: pin managed cold launch receipt owner, listener and write guards
import { resolveEnv } from "@llamactl/core/env";
import * as probeActual from "@llamactl/core/probe";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { LocalModelRunResidentProof } from "../../src/residency/local-modelrun-cold-owner.js";

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";
import {
  coldLaunchReceiptPath,
  openColdLaunchReceipts,
} from "../../src/server/managed-cold-launch-receipts.js";

// A stub listener probe drives the receipt's lsof check without shelling out.
// mock.module is process-global and patches live bindings, so the mock
// delegates to the real probe unless a test installed a stub, and afterAll
// re-registers the real exports. The copy leaves out
// `findTcpListenerAddresses`: a factory result that carries the real export
// under that key does not take effect in this bun.
const realFind = probeActual.findTcpListenerAddresses;
const probeRest: Record<string, unknown> = Object.fromEntries(
  Object.entries(probeActual).filter(([key]) => key !== "findTcpListenerAddresses"),
);
let stub: ((port: number, pid: number) => string[] | null) | null = null;
const calls: [number, number][] = [];
void mock.module("@llamactl/core/probe", () => ({
  ...probeRest,
  findTcpListenerAddresses: (
    port: number,
    pid: number,
    run?: (args: string[]) => Promise<string | null>,
  ): Promise<string[] | null> => {
    if (stub === null) return realFind(port, pid, run);
    calls.push([port, pid]);
    return Promise.resolve(stub(port, pid));
  },
}));

afterAll(() => {
  void mock.module("@llamactl/core/probe", () => ({
    ...probeRest,
    findTcpListenerAddresses: realFind,
  }));
});

const OWNER = "owner-a";
const DIGEST = "a".repeat(64);
const GENERATION = "d".repeat(64);
const OTHER_GENERATION = "e".repeat(64);

const PROOF = {
  effectiveSpecDigest: DIGEST,
  artifactRevision: "sha256:" + "b".repeat(64),
  policyRevision: "sha256:" + "c".repeat(64),
  contextTokens: 4096,
  endpoint: { host: "127.0.0.1", port: 18080 },
  pid: 4242,
} as const;

interface Generation {
  pid: number;
  runtimeGeneration: string;
}

interface Fixture {
  resolved: ReturnType<typeof resolveEnv>;
  dir: string;
  receiptPath: string;
  generations: Map<string, Generation>;
}

const dirs: string[] = [];

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-managed-cold-receipt-"));
  dirs.push(dir);
  const receiptPath = join(dir, "runtime", "workloads", "enabled", "cold-launch-receipt.json");
  mkdirSync(dirname(receiptPath), { recursive: true });
  const generations = new Map<string, Generation>();
  generations.set(`enabled|${DIGEST}`, { pid: 4242, runtimeGeneration: GENERATION });
  return {
    resolved: resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: join(dir, "runtime") }),
    dir,
    receiptPath,
    generations,
  };
}

function receiptBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    ownerNodeId: OWNER,
    workload: "enabled",
    effectiveSpecDigest: DIGEST,
    artifactRevision: "sha256:" + "b".repeat(64),
    policyRevision: "sha256:" + "c".repeat(64),
    contextTokens: 4096,
    endpoint: { host: "127.0.0.1", port: 18080 },
    pid: 4242,
    runtimeGeneration: GENERATION,
    ...overrides,
  });
}

function writeReceipt(fixture: Fixture, body: string): void {
  writeFileSync(fixture.receiptPath, body);
}

function openReceipts(
  fixture: Fixture,
  workloads: string[],
): ReturnType<typeof openColdLaunchReceipts> {
  return openColdLaunchReceipts(
    fixture.resolved,
    OWNER,
    workloads,
    (workload: string, digest: string): Generation | undefined =>
      fixture.generations.get(`${workload}|${digest}`),
  );
}

function defaultStub(): (port: number, pid: number) => string[] | null {
  return (port: number, pid: number): string[] | null =>
    port === 18080 && pid === 4242 ? ["127.0.0.1:18080"] : null;
}

beforeEach(() => {
  stub = defaultStub();
});

afterEach(() => {
  stub = null;
  calls.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("managed cold launch receipts", () => {
  test("the receipt path sits under the workload runtime directory", () => {
    const fixture = makeFixture();
    expect(coldLaunchReceiptPath(fixture.resolved, "enabled")).toBe(
      join(fixture.dir, "runtime", "workloads", "enabled", "cold-launch-receipt.json"),
    );
  });

  test("a matching receipt is verified at open", async () => {
    const fixture = makeFixture();
    const body = receiptBody();
    writeReceipt(fixture, body);
    const { readResident } = await openReceipts(fixture, ["enabled"]);
    expect(readResident("enabled")).toEqual(
      JSON.parse(body) as Readonly<LocalModelRunResidentProof>,
    );
    expect(calls).toEqual([[18080, 4242]]);
  });

  test("a receipt on disk for a workload outside the iterable is not resident", async () => {
    const fixture = makeFixture();
    writeReceipt(fixture, receiptBody());
    mkdirSync(join(fixture.dir, "runtime", "workloads", "ignored"), { recursive: true });
    writeFileSync(
      join(fixture.dir, "runtime", "workloads", "ignored", "cold-launch-receipt.json"),
      receiptBody({ workload: "ignored" }),
    );
    const { readResident } = await openReceipts(fixture, ["enabled"]);
    expect(readResident("ignored")).toBeUndefined();
  });

  test("an ::1 endpoint is resident when the bracketed listener form matches", async () => {
    const fixture = makeFixture();
    const body = receiptBody({ endpoint: { host: "::1", port: 18080 } });
    writeReceipt(fixture, body);
    stub = (port: number, pid: number): string[] | null =>
      port === 18080 && pid === 4242 ? ["[::1]:18080"] : null;
    const { readResident } = await openReceipts(fixture, ["enabled"]);
    expect(readResident("enabled")).toEqual(
      JSON.parse(body) as Readonly<LocalModelRunResidentProof>,
    );
  });

  interface SchemaRefusal {
    name: string;
    body: string;
  }

  const schemaRefusals: SchemaRefusal[] = [
    { name: "a foreign owner", body: receiptBody({ ownerNodeId: "owner-b" }) },
    { name: "a mismatched workload field", body: receiptBody({ workload: "other" }) },
    { name: "an extra key", body: JSON.stringify({ ...JSON.parse(receiptBody()), extra: 1 }) },
    {
      name: "a 0.0.0.0 endpoint host",
      body: receiptBody({ endpoint: { host: "0.0.0.0", port: 18080 } }),
    },
    {
      name: "a hostname endpoint host",
      body: receiptBody({ endpoint: { host: "localhost", port: 18080 } }),
    },
    { name: "a pid that does not own the port", body: receiptBody({ pid: 4243 }) },
    {
      name: "a stale runtime generation",
      body: receiptBody({ runtimeGeneration: OTHER_GENERATION }),
    },
    { name: "malformed JSON", body: "{not json" },
  ];

  for (const refusal of schemaRefusals) {
    test(`open refuses a receipt with ${refusal.name}`, async () => {
      const fixture = makeFixture();
      writeReceipt(fixture, refusal.body);
      const { readResident } = await openReceipts(fixture, ["enabled"]);
      expect(readResident("enabled")).toBeUndefined();
      // Positive control: the untouched valid receipt still verifies.
      writeReceipt(fixture, receiptBody());
      const control = await openReceipts(fixture, ["enabled"]);
      expect(control.readResident("enabled")).toBeDefined();
    });
  }

  interface ListenerRefusal {
    name: string;
    result: string[] | null;
  }

  const listenerRefusals: ListenerRefusal[] = [
    { name: "a listener on a different port", result: ["127.0.0.1:18081"] },
    { name: "a listener on a wildcard address", result: ["0.0.0.0:18080"] },
    { name: "no listener at all", result: null },
  ];

  for (const refusal of listenerRefusals) {
    test(`open refuses a receipt whose listener check yields ${refusal.name}`, async () => {
      const fixture = makeFixture();
      writeReceipt(fixture, receiptBody());
      stub = (): string[] | null => refusal.result;
      const { readResident } = await openReceipts(fixture, ["enabled"]);
      expect(readResident("enabled")).toBeUndefined();
      // Positive control: the default stub still verifies the same receipt.
      stub = defaultStub();
      const control = await openReceipts(fixture, ["enabled"]);
      expect(control.readResident("enabled")).toBeDefined();
    });
  }

  test("open refuses a receipt path that is a symlink (O_NOFOLLOW)", async () => {
    const fixture = makeFixture();
    const body = receiptBody();
    mkdirSync(join(fixture.dir, "outside"), { recursive: true });
    const validPath = join(fixture.dir, "outside", "cold-launch-receipt.json");
    writeFileSync(validPath, body);
    symlinkSync(validPath, fixture.receiptPath);
    const { readResident } = await openReceipts(fixture, ["enabled"]);
    expect(readResident("enabled")).toBeUndefined();
    // Positive control: a regular file with the same bytes verifies.
    rmSync(fixture.receiptPath);
    writeFileSync(fixture.receiptPath, body);
    const control = await openReceipts(fixture, ["enabled"]);
    expect(control.readResident("enabled")).toBeDefined();
  });

  test("open refuses a receipt path that is a directory", async () => {
    const fixture = makeFixture();
    rmSync(fixture.receiptPath, { force: true });
    mkdirSync(fixture.receiptPath);
    const { readResident } = await openReceipts(fixture, ["enabled"]);
    expect(readResident("enabled")).toBeUndefined();
    // Positive control: a regular file with the same bytes verifies.
    rmSync(fixture.receiptPath, { recursive: true, force: true });
    writeFileSync(fixture.receiptPath, receiptBody());
    const control = await openReceipts(fixture, ["enabled"]);
    expect(control.readResident("enabled")).toBeDefined();
  });

  test("open refuses a receipt whose generation moves during the listener probe", async () => {
    const fixture = makeFixture();
    writeReceipt(fixture, receiptBody());
    stub = (port: number, pid: number): string[] | null => {
      fixture.generations.set(`enabled|${DIGEST}`, {
        pid: 4242,
        runtimeGeneration: OTHER_GENERATION,
      });
      return port === 18080 && pid === 4242 ? ["127.0.0.1:18080"] : null;
    };
    const { readResident } = await openReceipts(fixture, ["enabled"]);
    // The generation is back to the receipt's, so only the post-probe recheck
    // at open can have kept this receipt out of the verified set.
    fixture.generations.set(`enabled|${DIGEST}`, { pid: 4242, runtimeGeneration: GENERATION });
    expect(readResident("enabled")).toBeUndefined();
    // Positive control: a probe that leaves the generation alone verifies.
    stub = defaultStub();
    const control = await openReceipts(fixture, ["enabled"]);
    expect(control.readResident("enabled")).toBeDefined();
  });

  test("open refuses a receipt path that is a FIFO without blocking (O_NONBLOCK)", () => {
    const fixture = makeFixture();
    execFileSync("mkfifo", [fixture.receiptPath]);
    // A blocking open of a FIFO with no writer never returns, and a sync block
    // defeats bun's per-test timer, so the probe runs in a child process with
    // a hard timeout: a hang becomes a kill and a failed assertion.
    const moduleUrl = new URL("../../src/server/managed-cold-launch-receipts.ts", import.meta.url);
    const script = `
      const { resolveEnv } = await import("@llamactl/core/env");
      const { openColdLaunchReceipts } = await import(process.argv[1]);
      const resolved = resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: process.argv[2] });
      const receipts = await openColdLaunchReceipts(resolved, "${OWNER}", ["enabled"], () => ({
        pid: 4242,
        runtimeGeneration: "${GENERATION}",
      }));
      process.stdout.write(receipts.readResident("enabled") === undefined ? "absent" : "present");
    `;
    const child = spawnSync(
      process.execPath,
      ["-e", script, fileURLToPath(moduleUrl), join(fixture.dir, "runtime")],
      {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        encoding: "utf8",
        timeout: 15_000,
        killSignal: "SIGKILL",
      },
    );
    expect(child.signal).toBeNull();
    expect(child.status).toBe(0);
    expect(child.stdout).toBe("absent");
    expect(statSync(fixture.receiptPath).isFIFO()).toBe(true);
  });

  test("readResident rechecks the receipt bytes, generation and presence live", async () => {
    const fixture = makeFixture();
    const body = receiptBody();
    writeReceipt(fixture, body);
    const { readResident } = await openReceipts(fixture, ["enabled"]);
    expect(readResident("enabled")).toBeDefined();
    // Rewritten with identical content but different bytes: not resident.
    writeFileSync(fixture.receiptPath, JSON.stringify(JSON.parse(body) as object, null, 2));
    expect(readResident("enabled")).toBeUndefined();
    // Exact original bytes restored: resident again.
    writeFileSync(fixture.receiptPath, body);
    expect(readResident("enabled")).toBeDefined();
    // Generation moves: not resident.
    fixture.generations.set(`enabled|${DIGEST}`, {
      pid: 4242,
      runtimeGeneration: OTHER_GENERATION,
    });
    expect(readResident("enabled")).toBeUndefined();
    fixture.generations.set(`enabled|${DIGEST}`, { pid: 4242, runtimeGeneration: GENERATION });
    expect(readResident("enabled")).toBeDefined();
    // Receipt removed: not resident.
    rmSync(fixture.receiptPath);
    expect(readResident("enabled")).toBeUndefined();
  });

  test("prepareLaunchReceipt requires a live generation whose pid matches", async () => {
    const fixture = makeFixture();
    const { prepareLaunchReceipt } = await openReceipts(fixture, ["enabled"]);
    fixture.generations.clear();
    expect(prepareLaunchReceipt("enabled", PROOF)).toBeUndefined();
    fixture.generations.set(`enabled|${DIGEST}`, { pid: 4243, runtimeGeneration: GENERATION });
    expect(prepareLaunchReceipt("enabled", PROOF)).toBeUndefined();
  });

  test("prepareLaunchReceipt persists a 0600 receipt and returns the generation", async () => {
    const fixture = makeFixture();
    const { readResident, prepareLaunchReceipt } = await openReceipts(fixture, ["enabled"]);
    const commit = prepareLaunchReceipt("enabled", PROOF);
    if (commit === undefined) throw new Error("prepare must return a launch callback");
    expect(await commit()).toBe(GENERATION);
    const expected =
      JSON.stringify({
        version: 1,
        ownerNodeId: OWNER,
        workload: "enabled",
        ...PROOF,
        runtimeGeneration: GENERATION,
      }) + "\n";
    expect(readFileSync(fixture.receiptPath, "utf8")).toBe(expected);
    expect(statSync(fixture.receiptPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(fixture.receiptPath)).sort()).toEqual(["cold-launch-receipt.json"]);
    expect(readResident("enabled")).toEqual({ ...PROOF, runtimeGeneration: GENERATION });
  });

  test("the launch callback refuses when the generation moves before publication", async () => {
    const fixture = makeFixture();
    const { prepareLaunchReceipt } = await openReceipts(fixture, ["enabled"]);
    const commit = prepareLaunchReceipt("enabled", PROOF);
    if (commit === undefined) throw new Error("prepare must return a launch callback");
    fixture.generations.set(`enabled|${DIGEST}`, {
      pid: 4242,
      runtimeGeneration: OTHER_GENERATION,
    });
    expect(await commit()).toBeUndefined();
    expect(() => statSync(fixture.receiptPath)).toThrow();
  });

  test("the launch callback refuses when no listener matches", async () => {
    const fixture = makeFixture();
    const { prepareLaunchReceipt } = await openReceipts(fixture, ["enabled"]);
    const commit = prepareLaunchReceipt("enabled", PROOF);
    if (commit === undefined) throw new Error("prepare must return a launch callback");
    stub = (): string[] | null => null;
    expect(await commit()).toBeUndefined();
    expect(() => statSync(fixture.receiptPath)).toThrow();
  });
});
