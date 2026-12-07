/**
 * #335 — pin the oMLX owner launch receipt guards in
 * src/server/omlx-owner-launch-receipt.ts: the verified-write path must
 * refuse to touch `launch` without a complete authority, must stay silent
 * on schema-invalid input, must clean up its temp file when the rename
 * fails (M10 witness, W6), and the read path must reject non-private
 * bases and files (group-only and world-only permission bits alike),
 * symlinks, hard links, oversized files and schema drift. R8 pins the
 * outcome for a directory at the receipt path; the read path's
 * `!stat.isFile()` check is defense in depth that R8 does not isolate,
 * because the nlink and EISDIR guards reject a directory on their own.
 * The proof section pins the canonical-HMAC contract independently of
 * the production code path.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";
import {
  omlxOwnerLaunchProof,
  type OmlxOwnerLaunchReceipt,
  readOmlxOwnerLaunchReceipt,
  writeVerifiedOmlxOwnerLaunchReceipt,
} from "../../src/server/omlx-owner-launch-receipt.js";

type LaunchFields = Pick<
  OmlxOwnerLaunchReceipt,
  "runtime" | "launch" | "build" | "state" | "signing"
>;
type AuthorityValue = { journal: string | undefined; generation: string | undefined };
type Authority = () => AuthorityValue;

const hex = (c: string): string => c.repeat(64);
const apiKey = "owner-key-" + "f".repeat(32);
const NAME = "llamactl-native-owner.json";
const TMP = /^\.llamactl-native-owner\.json\..+\.tmp$/;

const dirs: string[] = [];

function privateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llamactl-owner-receipt-"));
  dirs.push(dir);
  return dir;
}

const launch: LaunchFields = {
  runtime: { workload: "omlx-a", specDigest: hex("d"), pid: 4242, birthId: "birth-1" },
  launch: hex("b"),
  build: {
    version: "0.3.0",
    paths: ["/opt/omlx/bin", "/opt/omlx/lib"],
    launcherGeneration: hex("c"),
    slotAvailable: true,
  },
  state: hex("a"),
  signing: hex("e"),
};

const authority: Authority = () => ({ journal: hex("1"), generation: hex("2") });

function writeRaw(base: string, obj: unknown, mode = 0o600): void {
  const file = join(base, NAME);
  writeFileSync(file, JSON.stringify(obj) + "\n", { mode });
  chmodSync(file, mode);
}

function receiptBody(): Omit<OmlxOwnerLaunchReceipt, "proof"> {
  return {
    ...launch,
    version: 1,
    journal: hex("1"),
    generation: hex("2"),
    credential: createHash("sha256").update(apiKey).digest("hex"),
  };
}

function validReceipt(): OmlxOwnerLaunchReceipt {
  const rest = receiptBody();
  return { ...rest, proof: omlxOwnerLaunchProof(rest, apiKey) };
}

function countingLaunch(): { launch: LaunchFields; reads: () => number } {
  let n = 0;
  const counted: LaunchFields = {
    get runtime(): OmlxOwnerLaunchReceipt["runtime"] {
      n += 1;
      return launch.runtime;
    },
    get launch(): string {
      n += 1;
      return launch.launch;
    },
    get build(): OmlxOwnerLaunchReceipt["build"] {
      n += 1;
      return launch.build;
    },
    get state(): string {
      n += 1;
      return launch.state;
    },
    get signing(): string {
      n += 1;
      return launch.signing;
    },
  };
  return { launch: counted, reads: () => n };
}

afterEach((): void => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

describe("omlx owner launch receipt", () => {
  test("W1: a verified write round-trips with 0600 mode and no key material", () => {
    const base = privateDir();
    writeVerifiedOmlxOwnerLaunchReceipt(base, launch, apiKey, authority);
    expect(readOmlxOwnerLaunchReceipt(base)).toEqual(validReceipt());
    expect(statSync(join(base, NAME)).mode & 0o777).toBe(0o600);
    expect(readdirSync(base)).toEqual([NAME]);
    expect(readFileSync(join(base, NAME), "utf8")).not.toContain(apiKey);
  });

  test("W2: a missing or throwing authority returns before touching launch", () => {
    const authorities: Authority[] = [
      (): AuthorityValue => ({ journal: undefined, generation: hex("2") }),
      (): AuthorityValue => ({ journal: hex("1"), generation: undefined }),
      (): AuthorityValue => {
        throw new Error("authority unavailable");
      },
    ];
    for (const source of authorities) {
      const base = privateDir();
      const counter = countingLaunch();
      writeVerifiedOmlxOwnerLaunchReceipt(base, counter.launch, apiKey, source);
      expect(counter.reads()).toBe(0);
      expect(readdirSync(base)).toEqual([]);
    }
    // Positive control: the counter above is exercised by a real write.
    const control = privateDir();
    const counted = countingLaunch();
    writeVerifiedOmlxOwnerLaunchReceipt(control, counted.launch, apiKey, authority);
    expect(counted.reads()).toBeGreaterThan(0);
    expect(readOmlxOwnerLaunchReceipt(control)).toEqual(validReceipt());
  });

  test("W3: a schema-invalid launch writes nothing and does not throw", () => {
    const invalid: LaunchFields[] = [
      { ...launch, runtime: { ...launch.runtime, pid: 1 } },
      { ...launch, build: { ...launch.build, paths: ["relative"] } },
    ];
    for (const bad of invalid) {
      const base = privateDir();
      writeVerifiedOmlxOwnerLaunchReceipt(base, bad, apiKey, authority);
      expect(readdirSync(base)).toEqual([]);
    }
  });

  test("W4: a non-private base refuses the write; a missing base stays silent", () => {
    const base = privateDir();
    // Group bits and world-only bits must each be refused on their own.
    for (const mode of [0o750, 0o705]) {
      chmodSync(base, mode);
      writeVerifiedOmlxOwnerLaunchReceipt(base, launch, apiKey, authority);
      expect(readdirSync(base)).toEqual([]);
    }
    // Positive control: the same write lands once the base is private again.
    chmodSync(base, 0o700);
    writeVerifiedOmlxOwnerLaunchReceipt(base, launch, apiKey, authority);
    expect(readOmlxOwnerLaunchReceipt(base)).toEqual(validReceipt());
    expect((): void => {
      writeVerifiedOmlxOwnerLaunchReceipt(join(base, "absent"), launch, apiKey, authority);
    }).not.toThrow();
  });

  test("W5: a rewrite replaces the previous receipt", () => {
    const base = privateDir();
    writeVerifiedOmlxOwnerLaunchReceipt(base, launch, apiKey, authority);
    writeVerifiedOmlxOwnerLaunchReceipt(
      base,
      launch,
      apiKey,
      (): AuthorityValue => ({
        journal: hex("1"),
        generation: hex("3"),
      }),
    );
    expect(readOmlxOwnerLaunchReceipt(base)?.generation).toBe(hex("3"));
    expect(readdirSync(base)).toEqual([NAME]);
  });

  test("W6: a failing rename leaves no temp file behind (M10 witness)", () => {
    const base = privateDir();
    // The receipt path is a non-empty directory: renameSync throws
    // EISDIR/ENOTEMPTY and writeVerified must swallow it and clean up.
    mkdirSync(join(base, NAME), { mode: 0o700 });
    writeFileSync(join(base, NAME, "child"), "x");
    expect((): void => {
      writeVerifiedOmlxOwnerLaunchReceipt(base, launch, apiKey, authority);
    }).not.toThrow();
    expect(readdirSync(base).filter((entry: string): boolean => TMP.test(entry))).toEqual([]);
    expect(readdirSync(base)).toEqual([NAME]);
    expect(statSync(join(base, NAME)).isDirectory()).toBe(true);
    // Positive control: once the collision clears, the same base accepts
    // the write and no temp file lingers.
    rmSync(join(base, NAME), { recursive: true, force: true });
    writeVerifiedOmlxOwnerLaunchReceipt(base, launch, apiKey, authority);
    expect(readOmlxOwnerLaunchReceipt(base)).toEqual(validReceipt());
    expect(readdirSync(base)).toEqual([NAME]);
  });

  test("R1: a hand-written valid receipt reads back", () => {
    const base = privateDir();
    writeRaw(base, validReceipt());
    expect(readOmlxOwnerLaunchReceipt(base)).toEqual(validReceipt());
  });

  test("R2: a group- or world-readable receipt is rejected until tightened to 0600", () => {
    const base = privateDir();
    writeRaw(base, validReceipt(), 0o640);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
    // World-only bits must be rejected even with no group bits set.
    chmodSync(join(base, NAME), 0o604);
    expect(statSync(join(base, NAME)).mode & 0o777).toBe(0o604);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
    chmodSync(join(base, NAME), 0o600);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeDefined();
  });

  test("R3: a non-private base is rejected until it is 0700", () => {
    const base = privateDir();
    writeRaw(base, validReceipt());
    chmodSync(base, 0o755);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
    // World-only bits must be rejected even with no group bits set.
    chmodSync(base, 0o705);
    expect(statSync(base).mode & 0o777).toBe(0o705);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
    chmodSync(base, 0o700);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeDefined();
  });

  test("R4: a symlinked base directory is rejected", () => {
    const base = privateDir();
    writeRaw(base, validReceipt());
    const link = join(privateDir(), "link");
    symlinkSync(base, link);
    expect(readOmlxOwnerLaunchReceipt(link)).toBeUndefined();
    expect(readOmlxOwnerLaunchReceipt(base)).toBeDefined();
  });

  test("R5: a symlinked receipt file is rejected; a real copy is accepted", () => {
    const base = privateDir();
    const source = privateDir();
    writeRaw(source, validReceipt());
    symlinkSync(join(source, NAME), join(base, NAME));
    expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
    // Positive control: the same bytes as a regular private file read fine.
    unlinkSync(join(base, NAME));
    copyFileSync(join(source, NAME), join(base, NAME));
    chmodSync(join(base, NAME), 0o600);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeDefined();
  });

  test("R6: a hard-linked receipt is rejected until the alias is removed", () => {
    const base = privateDir();
    writeRaw(base, validReceipt());
    const alias = join(privateDir(), "alias.json");
    linkSync(join(base, NAME), alias);
    // The alias must actually exist, or the rejection below is vacuous.
    expect(statSync(join(base, NAME)).nlink).toBe(2);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
    unlinkSync(alias);
    expect(statSync(join(base, NAME)).nlink).toBe(1);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeDefined();
  });

  test("R7: the size cap accepts exactly 65536 bytes and rejects 65537", () => {
    const base = privateDir();
    const json = JSON.stringify(validReceipt());
    // Trailing whitespace is valid JSON, so only the size guard can
    // distinguish the two files.
    const atCap = json + " ".repeat(65_536 - json.length - 1) + "\n";
    expect(atCap.length).toBe(65_536);
    writeFileSync(join(base, NAME), atCap, { mode: 0o600 });
    expect(statSync(join(base, NAME)).size).toBe(65_536);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeDefined();
    writeFileSync(join(base, NAME), atCap + " ", { mode: 0o600 });
    expect(statSync(join(base, NAME)).size).toBe(65_537);
    expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
  });

  // Pins the outcome only: removing the `!stat.isFile()` check still passes,
  // since the nlink !== 1 check and the EISDIR read error reject a directory
  // too. isFile stays as defense in depth for other non-regular files.
  test("R8: a directory at the receipt path is rejected", () => {
    const base = privateDir();
    mkdirSync(join(base, NAME), { mode: 0o700 });
    expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
  });

  test("R9: the strict schema rejects drifted receipts and malformed JSON", () => {
    const variants: unknown[] = [
      { ...validReceipt(), extra: hex("f") },
      { ...validReceipt(), runtime: { ...validReceipt().runtime, extra: 1 } },
      { ...validReceipt(), version: 2 },
      { ...validReceipt(), journal: hex("a").toUpperCase() },
      { ...validReceipt(), runtime: { ...validReceipt().runtime, pid: 1 } },
      { ...validReceipt(), runtime: { ...validReceipt().runtime, pid: 2_147_483_648 } },
      { ...validReceipt(), runtime: { ...validReceipt().runtime, birthId: "" } },
    ];
    for (const variant of variants) {
      const base = privateDir();
      writeRaw(base, variant);
      expect(readOmlxOwnerLaunchReceipt(base)).toBeUndefined();
    }
    const malformed = privateDir();
    writeFileSync(join(malformed, NAME), "{not-json", { mode: 0o600 });
    expect(readOmlxOwnerLaunchReceipt(malformed)).toBeUndefined();
  });

  test("P1: the proof matches a hand-rolled canonical HMAC", () => {
    // localeCompare here mirrors production's canonical sort exactly.
    const sorter = (_key: string, value: unknown): unknown =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value;
    const rest = receiptBody();
    const canonical = JSON.stringify(rest, sorter);
    // The fixture's insertion order is unsorted, so sorting is exercised.
    expect(canonical).not.toBe(JSON.stringify(rest));
    expect(omlxOwnerLaunchProof(rest, apiKey)).toBe(
      createHmac("sha256", apiKey)
        .update("llamactl/omlx-owner-launch-v1\0")
        .update(canonical)
        .digest("hex"),
    );
  });

  test("P2: key insertion order does not change the proof", () => {
    const rest = receiptBody();
    const reversed: Omit<OmlxOwnerLaunchReceipt, "proof"> = {
      signing: hex("e"),
      state: hex("a"),
      build: {
        slotAvailable: true,
        launcherGeneration: hex("c"),
        paths: ["/opt/omlx/bin", "/opt/omlx/lib"],
        version: "0.3.0",
      },
      launch: hex("b"),
      runtime: { birthId: "birth-1", pid: 4242, specDigest: hex("d"), workload: "omlx-a" },
      credential: rest.credential,
      generation: rest.generation,
      journal: rest.journal,
      version: 1,
    };
    expect(omlxOwnerLaunchProof(reversed, apiKey)).toBe(omlxOwnerLaunchProof(rest, apiKey));
  });

  test("P3: paths order, birthId and apiKey all change the proof", () => {
    const rest = receiptBody();
    const baseline = omlxOwnerLaunchProof(rest, apiKey);
    const reversedPaths: Omit<OmlxOwnerLaunchReceipt, "proof"> = {
      ...rest,
      build: { ...rest.build, paths: [...rest.build.paths].reverse() },
    };
    expect(omlxOwnerLaunchProof(reversedPaths, apiKey)).not.toBe(baseline);
    const newBirth: Omit<OmlxOwnerLaunchReceipt, "proof"> = {
      ...rest,
      runtime: { ...rest.runtime, birthId: "birth-2" },
    };
    expect(omlxOwnerLaunchProof(newBirth, apiKey)).not.toBe(baseline);
    expect(omlxOwnerLaunchProof(rest, apiKey + "-rotated")).not.toBe(baseline);
  });
});
