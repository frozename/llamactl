// Part of #284 (DF-11): the console residencyStatus projection carries an unreadable store's error, with paths redacted.

import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONSOLE_ALLOWLIST } from "../../src/console/allowlist.js";

type OperationWire = {
  operationId: string;
  phase: string;
  createdAtMs?: number;
  updatedAtMs?: number;
};

type StoreWire = {
  scope: string;
  present: boolean;
  error?: string;
  nonterminal?: OperationWire[];
};

type ResidencyWire = {
  node: string;
  store?: StoreWire;
};

const P = "/sensitive/home/.llamactl/residency/operations.sqlite";
const SCOPE = "serving-process";
// A home directory with a space: ABSOLUTE_PATH_TOKEN alone stops at the space.
const SPACED_HOME = join(tmpdir(), "Jane Doe");
const SPACED_RESIDENCY = join(SPACED_HOME, ".llamactl", "residency");

const wire = (value: unknown): ResidencyWire | null =>
  JSON.parse(JSON.stringify(value)) as ResidencyWire | null;

function project(out: unknown): ResidencyWire | null {
  const entry = CONSOLE_ALLOWLIST["residencyStatus"];
  expect(entry).toBeDefined();
  return wire(entry!.project(out));
}

function inputWithStore(store: Record<string, unknown>): unknown {
  return { node: "local", store };
}

function erroredInput(error: unknown, path?: string): unknown {
  const store: Record<string, unknown> = {
    present: true,
    scope: SCOPE,
    error,
  };
  if (path !== undefined) store["path"] = path;
  return inputWithStore(store);
}

function hasKey(value: unknown, key: string): boolean | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? key in value
    : undefined;
}

describe("console residencyStatus store error projection (#284)", () => {
  test("E1: an unreadable store error projects without path or nonterminal keys", () => {
    const projected = project(erroredInput("database is locked", P));

    expect(projected).not.toBeNull();
    expect(projected?.store).toEqual({
      scope: SCOPE,
      present: true,
      error: "database is locked",
    });
    expect(hasKey(projected?.store, "path")).toBe(false);
    expect(hasKey(projected?.store, "nonterminal")).toBe(false);
  });

  test("E2: the store path is redacted inside an error without eating I/O", () => {
    const projected = project(erroredInput(`unable to open ${P}: disk I/O error`, P));

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("unable to open [redacted]: disk I/O error");
    expect(JSON.stringify(projected)).not.toContain("/sensitive");
  });

  test("E3: the store parent directory is redacted", () => {
    const projected = project(
      erroredInput("cannot create directory /sensitive/home/.llamactl/residency", P),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("cannot create directory [redacted]");
  });

  test("E4: the llamactl home directory is redacted inside quotes", () => {
    const projected = project(
      erroredInput("EACCES: permission denied, mkdir '/sensitive/home/.llamactl'", P),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("EACCES: permission denied, mkdir '[redacted]'");
  });

  test("E5: a sibling directory sharing only a prefix is redacted as a whole path", () => {
    const projected = project(
      erroredInput("unable to open /sensitive/home/.llamactl/residency2/x.sqlite", P),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("unable to open [redacted]");
    expect(projected?.store?.error).not.toContain("[redacted]2/");
  });

  test("E6: a WAL sibling of the store path does not leak the sensitive prefix", () => {
    const projected = project(erroredInput(`disk I/O error on ${P}-wal`, P));
    const error = projected?.store?.error;

    expect(projected).not.toBeNull();
    expect(error).toBeDefined();
    expect(error).not.toContain("/sensitive");
    expect(error?.startsWith("disk I/O error on [redacted]")).toBe(true);
  });

  test("E7: a home-relative store path is redacted", () => {
    const projected = project(
      erroredInput("cannot open ~/.llamactl/residency/operations.sqlite", P),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("cannot open [redacted]");
  });

  test("E8: an error without a path is unchanged when the raw path key is missing", () => {
    const projected = project(erroredInput("file is not a database"));

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("file is not a database");
  });

  test("E9: a basename-only store path does not corrupt a plain error", () => {
    const projected = project(erroredInput("file is not a database.", "operations.sqlite"));

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("file is not a database.");
  });

  test("S1: a store path whose basename has a space is redacted whole", () => {
    const storePath = join(SPACED_RESIDENCY, "operations copy.sqlite");
    const projected = project(
      erroredInput(`unable to open ${storePath}: disk I/O error`, storePath),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("unable to open [redacted]: disk I/O error");
    expect(JSON.stringify(projected)).not.toContain("Doe");
    expect(JSON.stringify(projected)).not.toContain("copy.sqlite");
  });

  test("S2: a store path with a colon and a comma is redacted whole", () => {
    const storePath = join(SPACED_RESIDENCY, "ops:main,v2.sqlite");
    const projected = project(erroredInput(`open ${storePath} failed`, storePath));

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("open [redacted] failed");
    expect(JSON.stringify(projected)).not.toContain("main,v2");
  });

  test("S3: the parent directory of a spaced store path is redacted whole", () => {
    const storePath = join(SPACED_RESIDENCY, "operations.sqlite");
    const projected = project(
      erroredInput(`cannot create directory ${SPACED_RESIDENCY}`, storePath),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("cannot create directory [redacted]");
    expect(JSON.stringify(projected)).not.toContain("Doe");
  });

  test("S4: a spaced home directory and paths below it are redacted whole", () => {
    const storePath = join(SPACED_RESIDENCY, "operations.sqlite");
    const llamactlHome = join(SPACED_HOME, ".llamactl");
    const projected = project(
      erroredInput(
        `EACCES: permission denied, mkdir '${llamactlHome}' (see ${join(SPACED_HOME, "notes.txt")})`,
        storePath,
      ),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe(
      "EACCES: permission denied, mkdir '[redacted]' (see [redacted])",
    );
  });

  // Pure-string cases: the projection never touches the filesystem.
  const LITERAL_SPACED_STORE = "/Users/Jane Doe/.llamactl/residency/operations.sqlite";

  test("W1: spaced paths wrapped in brackets, backticks or angle brackets are redacted", () => {
    const cases: [string, string][] = [
      ["open [/Users/Jane Doe/.llamactl/x]", "open [[redacted]]"],
      ["open `/Users/Jane Doe/.llamactl`", "open `[redacted]`"],
      ["open </Users/Jane Doe>", "open <[redacted]>"],
      ["open {/Users/Jane Doe/.llamactl/residency}", "open {[redacted]}"],
    ];
    for (const [error, expected] of cases) {
      const projected = project(erroredInput(error, LITERAL_SPACED_STORE));

      expect(projected).not.toBeNull();
      expect(projected?.store?.error).toBe(expected);
      expect(JSON.stringify(projected)).not.toContain("Doe");
    }
  });

  test("W2: space-free paths unrelated to the store are redacted inside wrappers", () => {
    const cases: [string, string][] = [
      ["open [/etc/secret-dir/a.db]", "open [[redacted]]"],
      ["open `/opt/private/b.db`", "open `[redacted]`"],
      ["open </srv/hidden>", "open <[redacted]>"],
      ["open {/var/keep/c}", "open {[redacted]}"],
      ["open [/sensitive/home/.llamactl]", "open [[redacted]]"],
    ];
    for (const [error, expected] of cases) {
      const projected = project(erroredInput(error, LITERAL_SPACED_STORE));

      expect(projected).not.toBeNull();
      expect(projected?.store?.error).toBe(expected);
    }
  });

  test("W3: a spaced ancestor followed by punctuation is redacted whole", () => {
    const cases: [string, string][] = [
      ["mkdir /Users/Jane Doe.", "mkdir [redacted]"],
      ["mkdir /Users/Jane Doe; retry", "mkdir [redacted]; retry"],
      ["mkdir /Users/Jane Doe, retry", "mkdir [redacted], retry"],
      ["mkdir /Users/Jane Doe/x; retry", "mkdir [redacted]; retry"],
    ];
    for (const [error, expected] of cases) {
      const projected = project(erroredInput(error, LITERAL_SPACED_STORE));

      expect(projected).not.toBeNull();
      expect(projected?.store?.error).toBe(expected);
      expect(JSON.stringify(projected)).not.toContain("Doe");
    }
  });

  test("W4: a shallow two-segment spaced ancestor is redacted", () => {
    const projected = project(erroredInput("mkdir '/Users/Jane Doe'", LITERAL_SPACED_STORE));

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("mkdir '[redacted]'");
  });

  test("W5: an ancestor glued to preceding text is still redacted", () => {
    const projected = project(erroredInput("open abc/sensitive/home/.llamactl", P));

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("open abc[redacted]");
    expect(JSON.stringify(projected)).not.toContain("/sensitive");
  });

  test("W6: every occurrence of a spaced ancestor is redacted", () => {
    const projected = project(
      erroredInput("rename /Users/Jane Doe/a to /Users/Jane Doe/b failed", LITERAL_SPACED_STORE),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("rename [redacted] to [redacted] failed");
    expect(JSON.stringify(projected)).not.toContain("Doe");
  });

  test("W7: a one-segment ancestor with a space is redacted; plain ones are not exact-matched", () => {
    const spaced = project(erroredInput("mkdir /Jane Doe failed", "/Jane Doe/ops.sqlite"));

    expect(spaced).not.toBeNull();
    expect(spaced?.store?.error).toBe("mkdir [redacted] failed");
    expect(JSON.stringify(spaced)).not.toContain("Doe");

    // `/tmp` is not matched as an exact string, so `x/tmp` (no path-token
    // start) survives while the bare `/tmp` token is still redacted.
    const plain = project(erroredInput("mkdir x/tmp and /tmp failed", "/tmp/ops.sqlite"));

    expect(plain).not.toBeNull();
    expect(plain?.store?.error).toBe("mkdir x/tmp and [redacted] failed");
  });

  test("W8: a path token glued before a spaced ancestor redacts as one token", () => {
    const projected = project(
      erroredInput("open /private/Users/Jane Doe/.llamactl failed", LITERAL_SPACED_STORE),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store?.error).toBe("open [redacted] failed");
    expect(JSON.stringify(projected)).not.toContain("Doe");
  });

  test("G1: a healthy store keeps nonterminal rows without an error key", () => {
    const projected = project(
      inputWithStore({
        path: P,
        present: true,
        scope: SCOPE,
        nonterminal: [
          {
            operationId: "op-1",
            phase: "pending",
            createdAtMs: 1,
            updatedAtMs: 2,
          },
        ],
      }),
    );

    expect(projected).not.toBeNull();
    expect(hasKey(projected?.store, "error")).toBe(false);
    expect(projected?.store?.nonterminal).toEqual([
      {
        operationId: "op-1",
        phase: "pending",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
    ]);
  });

  test("G2: an absent healthy store projects exactly scope and present", () => {
    const projected = project(
      inputWithStore({
        path: P,
        present: false,
        scope: SCOPE,
      }),
    );

    expect(projected).not.toBeNull();
    expect(projected?.store).toEqual({ scope: SCOPE, present: false });
  });

  test("G3: non-string and empty errors are omitted", () => {
    for (const error of [42, ""]) {
      const projected = project(erroredInput(error, P));

      expect(projected).not.toBeNull();
      expect(projected?.store).toEqual({ scope: SCOPE, present: true });
      expect(hasKey(projected?.store, "error")).toBe(false);
    }
  });
});
