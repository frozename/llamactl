// Part of #335: pins recoverOmlxOwnerCredential's pid, key-shape, entry-anchor, argv and digest/current guards and omlxCredentialDigest.

import { afterEach, describe, expect, test } from "bun:test";

import {
  omlxCredentialDigest,
  recoverOmlxOwnerCredential,
} from "../../src/server/omlx-owner-credential.js";

const KEY = "ab".repeat(32);
const OTHER = "cd".repeat(32);

type Holder = Bun.Subprocess<"pipe", "pipe", "ignore">;

const holders: Holder[] = [];

interface CountedCurrent {
  fn: () => boolean;
  calls: () => number;
}

const counted = (answers: boolean[]): CountedCurrent => {
  let calls = 0;
  return {
    fn: () => answers[Math.min(calls++, answers.length - 1)] ?? false,
    calls: () => calls,
  };
};

async function spawnHolder(env: Record<string, string>, argv: string[] = []): Promise<Holder> {
  const child = Bun.spawn(
    [process.execPath, "-e", "process.stdout.write('ready\\n'); await Bun.stdin.text();", ...argv],
    { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  holders.push(child);
  const reader = child.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  return child;
}

afterEach(async () => {
  while (holders.length > 0) {
    const child = holders.pop();
    if (child === undefined) {
      continue;
    }
    child.kill();
    await child.exited;
  }
});

test("D1: omlxCredentialDigest is sha256 lower-case hex", () => {
  expect(omlxCredentialDigest("abc")).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  expect(omlxCredentialDigest(KEY)).toMatch(/^[0-9a-f]{64}$/);
});

test("P1: invalid pids return undefined before consulting current", async () => {
  for (const pid of [0, 1, -1, 1.5, NaN, 2_147_483_648]) {
    const current = counted([true]);
    expect(
      await recoverOmlxOwnerCredential(pid, omlxCredentialDigest(KEY), current.fn),
    ).toBeUndefined();
    expect(current.calls()).toBe(0);
  }
});

test("P2: a non-current owner returns undefined after one current check", async () => {
  const current = counted([false]);
  expect(
    await recoverOmlxOwnerCredential(process.pid, omlxCredentialDigest(KEY), current.fn),
  ).toBeUndefined();
  expect(current.calls()).toBe(1);
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "spawned process recovery",
  () => {
    test("R1: recovers a matching key from a current child", async () => {
      const child = await spawnHolder({ OMLX_API_KEY: KEY });
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(KEY), current.fn),
      ).toBe(KEY);
      expect(current.calls()).toBe(2);
    });

    test("R2: refuses the child key when the digest differs", async () => {
      const child = await spawnHolder({ OMLX_API_KEY: KEY });
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(OTHER), current.fn),
      ).toBeUndefined();
    });

    test("R3: refuses a matching key when current becomes false after the read", async () => {
      const child = await spawnHolder({ OMLX_API_KEY: KEY });
      const current = counted([true, false]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(KEY), current.fn),
      ).toBeUndefined();
      expect(current.calls()).toBe(2);
    });

    test("K1: refuses an upper-case key shape", async () => {
      const upper = "AB".repeat(32);
      const child = await spawnHolder({ OMLX_API_KEY: upper });
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(upper), current.fn),
      ).toBeUndefined();
    });

    test("K2: refuses a 63-character key", async () => {
      const short = `${"ab".repeat(31)}a`;
      const child = await spawnHolder({ OMLX_API_KEY: short });
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(short), current.fn),
      ).toBeUndefined();
    });

    test("K3: refuses a 65-character key", async () => {
      const long = `${KEY}a`;
      const child = await spawnHolder({ OMLX_API_KEY: long });
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(long), current.fn),
      ).toBeUndefined();
    });

    test("K4: refuses when no credential variable exists", async () => {
      const child = await spawnHolder({ X: "1" });
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(KEY), current.fn),
      ).toBeUndefined();
    });

    test("K5: refuses a credential suffix in another variable name", async () => {
      const child = await spawnHolder({ NOT_OMLX_API_KEY: OTHER });
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(OTHER), current.fn),
      ).toBeUndefined();
    });

    test("K6: refuses a credential carried only by argv", async () => {
      const child = await spawnHolder({ X: "1" }, [`OMLX_API_KEY=${OTHER}`]);
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(OTHER), current.fn),
      ).toBeUndefined();
    });

    test("E1: an exited child resolves undefined without throwing", async () => {
      const child = await spawnHolder({ OMLX_API_KEY: KEY });
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      const current = counted([true]);
      expect(
        await recoverOmlxOwnerCredential(child.pid, omlxCredentialDigest(KEY), current.fn),
      ).toBeUndefined();
    });
  },
);
