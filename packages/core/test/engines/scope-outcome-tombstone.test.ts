// #335 batch 104: the three scope surfaces that reach an operator but had no
// direct test — the outcome text every fallback log and required-scope refusal
// is built from, the `.scope-stop` tombstone that closes the fallback gate for a
// unit a teardown is already draining, and the `.scope-pending` record guards
// (pid/unit validation plus the ownership rule that keeps a restart from
// clearing the launch that owns the handshake). Fixtures are plain JSON strings
// under a temp dir; nothing is spawned.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  describeScopeOutcome,
  isScopeFallback,
  readScopePending,
  removeScopePendingIfOwned,
  type ScopeOutcome,
  scopeRequiredRefusal,
  scopeStopNames,
  writeScopePending,
  writeScopeStop,
} from "../../src/engines/scope.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const UNIT = "llamactl-engine-gufo-0123456789ab.scope";
const OTHER_UNIT = "llamactl-engine-gufo-111111111111.scope";
const SANITIZED_UNIT = "llamactl-engine-gufo_q4_x_y-0123456789ab.scope";
const TERM: NodeJS.Signals = "SIGTERM";
const KILL: NodeJS.Signals = "SIGKILL";
const LLAMA_STEM = "llama-server";
const HOST_STEM = "modelhost";

const root = mkdtempSync(join(tmpdir(), "llamactl-scope-outcome-tombstone-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function dirFor(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

interface OutcomeRow {
  readonly outcome: ScopeOutcome;
  readonly bare: string;
  readonly scoped: string;
}

const OUTCOME_ROWS: readonly OutcomeRow[] = [
  {
    outcome: { kind: "established" },
    bare: "engine established",
    scoped: `engine established in scope ${UNIT}`,
  },
  {
    outcome: { kind: "engine-exited", code: 3, signal: TERM },
    bare: "engine exited (code 3, signal SIGTERM)",
    scoped: `engine exited in scope ${UNIT} (code 3, signal SIGTERM)`,
  },
  {
    outcome: { kind: "engine-exited", code: null, signal: KILL },
    bare: "engine exited (code null, signal SIGKILL)",
    scoped: `engine exited in scope ${UNIT} (code null, signal SIGKILL)`,
  },
  {
    outcome: { kind: "engine-exited", code: 0, signal: null },
    bare: "engine exited (code 0, signal null)",
    scoped: `engine exited in scope ${UNIT} (code 0, signal null)`,
  },
  {
    outcome: { kind: "pre-exec-failed", code: 1 },
    bare: "systemd-run failed before exec (code 1)",
    scoped: `systemd-run failed before exec in scope ${UNIT} (code 1)`,
  },
  {
    outcome: { kind: "signalled-pre-exec", signal: TERM },
    bare: "systemd-run signalled before exec (SIGTERM)",
    scoped: `systemd-run signalled before exec in scope ${UNIT} (SIGTERM)`,
  },
  {
    outcome: { kind: "hung-killed" },
    bare: "scope hung before exec and was killed",
    scoped: `scope hung before exec in scope ${UNIT} and was killed`,
  },
  {
    outcome: { kind: "engine-killed" },
    bare: "engine was killed after exec",
    scoped: `engine was killed after exec in scope ${UNIT}`,
  },
  {
    outcome: { kind: "hung-unreaped" },
    bare: "scope did not exit after SIGKILL",
    scoped: `scope did not exit after SIGKILL in scope ${UNIT}`,
  },
  {
    outcome: { kind: "aborted" },
    bare: "scope launch aborted",
    scoped: `scope launch aborted in scope ${UNIT}`,
  },
];

describe("describeScopeOutcome text", () => {
  test("every outcome kind renders its exact bare text", () => {
    for (const row of OUTCOME_ROWS) {
      expect(describeScopeOutcome(row.outcome)).toBe(row.bare);
    }
  });

  test("every outcome text names the scope unit when one is given", () => {
    for (const row of OUTCOME_ROWS) {
      expect(describeScopeOutcome(row.outcome, UNIT)).toBe(row.scoped);
    }
  });

  test("no outcome text is shared between kinds", () => {
    const texts = OUTCOME_ROWS.map((row) => row.bare);
    expect(new Set(texts).size).toBe(texts.length);
  });

  test("a required-scope refusal embeds the outcome text and the unit", () => {
    const outcome: ScopeOutcome = { kind: "hung-killed" };
    expect(scopeRequiredRefusal(describeScopeOutcome(outcome, UNIT))).toBe(
      `engine scope required (scope hung before exec in scope ${UNIT} and was killed); refusing direct spawn`,
    );
  });
});

describe("scope stop tombstones", () => {
  test("a tombstone names exactly the unit it was written for", () => {
    const dir = dirFor("stop-match");
    writeScopeStop(dir, LLAMA_STEM, UNIT);
    expect(scopeStopNames(dir, LLAMA_STEM, UNIT)).toBe(true);
    // A restart relaunches under a fresh nonce, so the previous unit's
    // tombstone must not gate it.
    expect(scopeStopNames(dir, LLAMA_STEM, OTHER_UNIT)).toBe(false);
  });

  test("the tombstone file is the documented JSON object", () => {
    const dir = dirFor("stop-shape");
    writeScopeStop(dir, LLAMA_STEM, UNIT);
    expect(JSON.parse(readFileSync(join(dir, `${LLAMA_STEM}.scope-stop`), "utf8"))).toEqual({
      scopeUnit: UNIT,
    });
    // The stop record lives beside, and independently of, the pending record.
    expect(readScopePending(dir, LLAMA_STEM)).toBeNull();
  });

  test("a tombstone is read per stem, the same key the launcher writes under", () => {
    const dir = dirFor("stop-stem");
    writeScopeStop(dir, HOST_STEM, UNIT);
    expect(scopeStopNames(dir, HOST_STEM, UNIT)).toBe(true);
    expect(scopeStopNames(dir, LLAMA_STEM, UNIT)).toBe(false);
  });

  test("a missing, unreadable or malformed tombstone names no unit", () => {
    const missing = dirFor("stop-missing");
    expect(scopeStopNames(missing, LLAMA_STEM, UNIT)).toBe(false);

    const malformed: readonly string[] = [
      "",
      "{",
      "not json",
      "null",
      "[]",
      JSON.stringify({}),
      JSON.stringify({ scopeUnit: 7 }),
      JSON.stringify({ scopeUnit: [UNIT] }),
    ];
    for (const payload of malformed) {
      const dir = dirFor("stop-malformed");
      writeFileSync(join(dir, `${LLAMA_STEM}.scope-stop`), payload);
      expect(scopeStopNames(dir, LLAMA_STEM, UNIT)).toBe(false);
    }
  });

  test("a matching tombstone closes the gate a pre-exec failure opened", () => {
    const dir = dirFor("stop-gate");
    const outcome: ScopeOutcome = { kind: "pre-exec-failed", code: 1 };
    writeScopeStop(dir, LLAMA_STEM, UNIT);
    // The caller's gate is `isScopeFallback(outcome) && !scopeStopNames(...)`:
    // a deliberate stop keeps the engine down even though the outcome alone is
    // fallback-eligible, so the double-boot the tombstone exists to prevent
    // stays prevented.
    expect(isScopeFallback(outcome)).toBe(true);
    expect(isScopeFallback(outcome) && !scopeStopNames(dir, LLAMA_STEM, UNIT)).toBe(false);
    expect(isScopeFallback(outcome) && !scopeStopNames(dir, LLAMA_STEM, OTHER_UNIT)).toBe(true);
  });
});

describe("scope pending record guards", () => {
  test("writeScopePending round-trips the wrapper pid and the unit", () => {
    const dir = dirFor("pending-roundtrip");
    writeScopePending(dir, LLAMA_STEM, 4242, UNIT);
    expect(readScopePending(dir, LLAMA_STEM)).toEqual({ pid: 4242, scopeUnit: UNIT });
    expect(JSON.parse(readFileSync(join(dir, `${LLAMA_STEM}.scope-pending`), "utf8"))).toEqual({
      pid: 4242,
      scopeUnit: UNIT,
    });
  });

  test("a pending record accepts a sanitized workload and ignores extra keys", () => {
    const dir = dirFor("pending-accepts");
    writeFileSync(
      join(dir, `${HOST_STEM}.scope-pending`),
      JSON.stringify({ pid: 7, scopeUnit: SANITIZED_UNIT, stray: true }),
    );
    expect(readScopePending(dir, HOST_STEM)).toEqual({ pid: 7, scopeUnit: SANITIZED_UNIT });
  });

  test("a pending record with an unusable pid reads back null", () => {
    const rejected: readonly string[] = [
      JSON.stringify({ pid: 0, scopeUnit: UNIT }),
      JSON.stringify({ pid: -4242, scopeUnit: UNIT }),
      JSON.stringify({ pid: 4242.5, scopeUnit: UNIT }),
      JSON.stringify({ pid: "4242", scopeUnit: UNIT }),
      JSON.stringify({ pid: null, scopeUnit: UNIT }),
      JSON.stringify({ scopeUnit: UNIT }),
    ];
    for (const payload of rejected) {
      const dir = dirFor("pending-pid");
      writeFileSync(join(dir, `${LLAMA_STEM}.scope-pending`), payload);
      expect(readScopePending(dir, LLAMA_STEM)).toBeNull();
    }
  });

  test("a pending record with a unit that is not a scope unit reads back null", () => {
    const rejected: readonly string[] = [
      JSON.stringify({ pid: 4242, scopeUnit: "llamactl-engine-gufo-0123456789ab" }),
      JSON.stringify({ pid: 4242, scopeUnit: "llamactl-engine-gufo-0123456789abc.scope" }),
      JSON.stringify({ pid: 4242, scopeUnit: "llamactl-engine-Gufo-0123456789ab.scope" }),
      JSON.stringify({ pid: 4242, scopeUnit: "init.scope" }),
      JSON.stringify({ pid: 4242, scopeUnit: "llamactl-engine-gufo-0123456789ab.scope.deref" }),
      JSON.stringify({ pid: 4242, scopeUnit: 42 }),
      JSON.stringify({ pid: 4242 }),
    ];
    for (const payload of rejected) {
      const dir = dirFor("pending-unit");
      writeFileSync(join(dir, `${LLAMA_STEM}.scope-pending`), payload);
      expect(readScopePending(dir, LLAMA_STEM)).toBeNull();
    }
  });

  test("a missing or corrupt pending file reads back null", () => {
    const missing = dirFor("pending-missing");
    expect(readScopePending(missing, LLAMA_STEM)).toBeNull();

    const corrupt: readonly string[] = ["", "{", "not json", "null", "42"];
    for (const payload of corrupt) {
      const dir = dirFor("pending-corrupt");
      writeFileSync(join(dir, `${LLAMA_STEM}.scope-pending`), payload);
      expect(readScopePending(dir, LLAMA_STEM)).toBeNull();
    }
  });

  test("removeScopePendingIfOwned clears only its owner's record", () => {
    const dir = dirFor("pending-owner");
    writeScopePending(dir, LLAMA_STEM, 4242, UNIT);

    removeScopePendingIfOwned(dir, LLAMA_STEM, 1111);
    expect(readScopePending(dir, LLAMA_STEM)).toEqual({ pid: 4242, scopeUnit: UNIT });
    expect(existsSync(join(dir, `${LLAMA_STEM}.scope-pending`))).toBe(true);

    removeScopePendingIfOwned(dir, LLAMA_STEM, 4242);
    expect(readScopePending(dir, LLAMA_STEM)).toBeNull();
    expect(existsSync(join(dir, `${LLAMA_STEM}.scope-pending`))).toBe(false);
  });

  test("a record nobody can claim is swept, and a missing one is a no-op", () => {
    const dir = dirFor("pending-sweep");
    writeFileSync(join(dir, `${LLAMA_STEM}.scope-pending`), "{ stale");
    removeScopePendingIfOwned(dir, LLAMA_STEM, 9999);
    expect(existsSync(join(dir, `${LLAMA_STEM}.scope-pending`))).toBe(false);

    removeScopePendingIfOwned(dir, LLAMA_STEM, 9999);
    expect(readScopePending(dir, LLAMA_STEM)).toBeNull();
  });
});
