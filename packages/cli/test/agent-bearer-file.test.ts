// #335 batch 91: direct coverage for the two pure helpers behind
// --central-bearer-file / --tunnel-bearer-file: readBearerFile (the owner-only
// mode rule, the regular-file rule, the trim and the empty refusal) and
// keychainBearerRefProblem (scheme, trim and the first-slash split). Errors
// must name the flag and the path only — never the token.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readBearerFile } from "../src/commands/agent-bearer-file.js";
import {
  KEYCHAIN_REF_PREFIX,
  keychainBearerRefProblem,
  keychainRefShapeError,
} from "../src/commands/bearer-ref.js";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const LABEL = "--central-bearer-file";
const OTHER_LABEL = "--tunnel-bearer-file";
const REF_LABEL = "--central-bearer-ref";
const SECRET = "secret-tok-xyz";

type BearerResult = ReturnType<typeof readBearerFile>;

function bearerError(result: BearerResult): string {
  expect("error" in result).toBe(true);
  if (!("error" in result)) {
    throw new Error("expected an error result");
  }
  return result.error;
}

// The expected mode strings are literals, not recomputed from the mode, so
// the zero padding stays pinned.
function modeError(path: string, shown: string): string {
  return `${LABEL}: bearer file ${path} has mode ${shown}; it must not be readable by group or others (run: chmod 600 ${path})`;
}

describe("readBearerFile (#289)", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "llamactl-bearer-file-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // The mode is always chmodded after the write so the process umask cannot
  // change what the caller under test observes.
  function writeBearer(name: string, contents: string, mode: number): string {
    const path = join(dir, name);
    writeFileSync(path, contents);
    chmodSync(path, mode);
    return path;
  }

  test("accepts a 0600 file and trims the token exactly", () => {
    const path = writeBearer("trim.bearer", "\r\n  tok-abc \t\r\n", 0o600);
    expect(readBearerFile(path, LABEL)).toEqual({ bearer: "tok-abc" });
  });

  test("treats a whitespace-only 0600 file as empty", () => {
    const path = writeBearer("blank.bearer", "  \n\t\n", 0o600);
    expect(bearerError(readBearerFile(path, LABEL))).toBe(`${LABEL}: bearer file ${path} is empty`);
  });

  test("treats a zero-length 0600 file as empty", () => {
    const path = writeBearer("zero.bearer", "", 0o600);
    expect(bearerError(readBearerFile(path, LABEL))).toBe(`${LABEL}: bearer file ${path} is empty`);
  });

  test("reports a missing file as a read failure with the OS reason", () => {
    const path = join(dir, "no-such.bearer");
    const err = bearerError(readBearerFile(path, LABEL));
    expect(err.startsWith(`${LABEL}: cannot read bearer file ${path}: `)).toBe(true);
    expect(err).toContain("ENOENT");
  });

  test("refuses a directory, not just a bad mode", () => {
    const subdir = join(dir, "bearer-dir");
    mkdirSync(subdir);
    chmodSync(subdir, 0o700);
    expect(bearerError(readBearerFile(subdir, LABEL))).toBe(
      `${LABEL}: bearer file ${subdir} is not a regular file`,
    );
  });

  describe.skipIf(process.platform === "win32")("owner-only mode mask", () => {
    const acceptedModes: [number, string][] = [
      [0o400, "0400"],
      [0o700, "0700"],
    ];
    // Write-only group/other bits are refused too: the mask is 0o077, not
    // 0o044, because group/other write access can swap the bearer out.
    const weakModes: [number, string][] = [
      [0o620, "0620"],
      [0o602, "0602"],
      [0o604, "0604"],
      [0o660, "0660"],
    ];

    test.each(acceptedModes)("accepts owner-only mode %s", (mode: number, shown: string): void => {
      const path = writeBearer(`accept-${shown}.bearer`, "tok-abc\n", mode);
      expect(readBearerFile(path, LABEL)).toEqual({ bearer: "tok-abc" });
    });

    test.each(weakModes)(
      "refuses mode %s and hides the token",
      (mode: number, shown: string): void => {
        const path = writeBearer(`weak-${shown}.bearer`, SECRET, mode);
        const err = bearerError(readBearerFile(path, LABEL));
        expect(err).toContain(modeError(path, shown));
        expect(err).not.toContain(SECRET);
      },
    );

    test("zero-pads the reported mode for world-write-only 0o020", () => {
      const path = writeBearer("world-write.bearer", SECRET, 0o020);
      const err = bearerError(readBearerFile(path, LABEL));
      expect(err).toContain("has mode 0020;");
      expect(err).toContain(modeError(path, "0020"));
      expect(err).not.toContain(SECRET);
    });

    test("echoes the flag label it was given, verbatim", () => {
      const path = writeBearer("label.bearer", SECRET, 0o644);
      const err = bearerError(readBearerFile(path, OTHER_LABEL));
      expect(err).toContain(`${OTHER_LABEL}: bearer file ${path}`);
      expect(err).not.toContain(LABEL);
    });
  });
});

describe("keychainBearerRefProblem (#289)", () => {
  test("exposes the keychain: prefix", () => {
    expect(KEYCHAIN_REF_PREFIX).toBe("keychain:");
  });

  // The account is everything after the FIRST slash, so extra slashes and a
  // trailing slash stay valid; outer whitespace is trimmed before the check.
  test.each([
    "keychain:llamactl/tunnel-bearer",
    "  keychain:svc/acct  ",
    "keychain:svc/acct/extra",
    "keychain:svc/acct/",
  ])("accepts %s", (ref: string): void => {
    expect(keychainBearerRefProblem(ref)).toBeNull();
  });

  test.each(["Keychain:svc/acct", "KEYCHAIN:svc/acct", "env:FOO", "file:/x", "", " svc/acct"])(
    "reports scheme for %s",
    (ref: string): void => {
      expect(keychainBearerRefProblem(ref)).toBe("scheme");
    },
  );

  test.each(["keychain: /acct", "keychain:svc/  ", "keychain:   ", "keychain:svc"])(
    "reports shape for %s",
    (ref: string): void => {
      expect(keychainBearerRefProblem(ref)).toBe("shape");
    },
  );

  test("shapes the error from the flag label only", () => {
    expect(keychainRefShapeError(REF_LABEL)).toBe(
      "--central-bearer-ref must be keychain:<service>/<account> with a non-empty service and account",
    );
  });
});
