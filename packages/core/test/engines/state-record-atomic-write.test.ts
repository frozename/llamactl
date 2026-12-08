// #806: ModelHost state, starting and start-attempt records are launch-ownership
// handoffs, so replacing one must be atomic and must never write through a
// pre-existing symlink. These RED pins use plain temp-dir files only.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedEnv } from "../../src/types.js";

import {
  modelhostPidFile,
  modelhostStartAttemptFile,
  modelhostStartingFile,
  modelhostStateFile,
  readModelHostStartAttempt,
  readModelHostStarting,
  readModelHostState,
  writeModelHostStartAttempt,
  writeModelHostStarting,
  writeModelHostState,
} from "../../src/engines/state.js";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";
import { workloadRuntimeDir } from "../../src/workloadRuntime.js";

type ModelHostStateForTest = Parameters<typeof writeModelHostState>[0];
type ModelHostStartingStateForTest = Parameters<typeof writeModelHostStarting>[0];

const KEY = { name: "state-record-atomic" };
const STARTED_AT = "2026-12-06T00:00:00.000Z";

let tmp: string;
let resolved: ResolvedEnv;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-state-record-atomic-"));
  resolved = { LOCAL_AI_RUNTIME_DIR: tmp } as ResolvedEnv;
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function stateFor(pid: number): ModelHostStateForTest {
  return {
    kind: "ModelHost",
    engine: "llamacpp",
    pid,
    host: "127.0.0.1",
    port: 8080,
    modelAliases: ["fork/model.gguf", "model.gguf"],
    startedAt: STARTED_AT,
    specHash: `state-hash-${String(pid)}`,
  };
}

function startingFor(pid: number): ModelHostStartingStateForTest {
  return {
    kind: "ModelHostStarting",
    engine: "llamacpp",
    pid,
    startedAt: STARTED_AT,
    specHash: `starting-hash-${String(pid)}`,
  };
}

function runtimeDir(): string {
  return workloadRuntimeDir(resolved, KEY);
}

function prepareRuntimeDir(): void {
  mkdirSync(runtimeDir(), { recursive: true });
}

function expectNoTempResidue(): void {
  expect(readdirSync(runtimeDir()).filter((name) => name.includes(".tmp-"))).toEqual([]);
}

describe("ModelHost state record atomic replacement", () => {
  test("writeModelHostState replacement installs new state and pid inodes", () => {
    writeModelHostState(stateFor(1111), KEY, resolved);
    const statePath = modelhostStateFile(resolved, KEY);
    const pidPath = modelhostPidFile(resolved, KEY);
    const stateIno = statSync(statePath).ino;
    const pidIno = statSync(pidPath).ino;

    writeModelHostState(stateFor(2222), KEY, resolved);

    expect(statSync(statePath).ino).not.toBe(stateIno);
    expect(statSync(pidPath).ino).not.toBe(pidIno);
    expect(readModelHostState(KEY, resolved)?.pid).toBe(2222);
    expectNoTempResidue();
  });

  test("writeModelHostStarting replacement installs a new inode", () => {
    const first = startingFor(1111);
    const second = startingFor(2222);
    writeModelHostStarting(first, KEY, resolved);
    const recordPath = modelhostStartingFile(resolved, KEY);
    const ino = statSync(recordPath).ino;

    writeModelHostStarting(second, KEY, resolved);

    expect(statSync(recordPath).ino).not.toBe(ino);
    expect(readModelHostStarting(KEY, resolved)).toEqual(second);
    expectNoTempResidue();
  });

  test("writeModelHostStartAttempt replacement installs a new inode", () => {
    writeModelHostStartAttempt(KEY, "attempt-hash-first", resolved);
    const recordPath = modelhostStartAttemptFile(resolved, KEY);
    const ino = statSync(recordPath).ino;

    writeModelHostStartAttempt(KEY, "attempt-hash-second", resolved);

    expect(statSync(recordPath).ino).not.toBe(ino);
    expect(readModelHostStartAttempt(KEY, resolved)).toBe("attempt-hash-second");
    expectNoTempResidue();
  });

  test("writeModelHostState replaces a modelhost.state symlink instead of following it", () => {
    prepareRuntimeDir();
    const outside = join(tmp, "outside-state.txt");
    const recordPath = modelhostStateFile(resolved, KEY);
    writeFileSync(outside, "SENTINEL");
    symlinkSync(outside, recordPath);

    writeModelHostState(stateFor(3333), KEY, resolved);

    expect(readFileSync(outside, "utf8")).toBe("SENTINEL");
    expect(lstatSync(recordPath).isSymbolicLink()).toBe(false);
    expect(readModelHostState(KEY, resolved)?.pid).toBe(3333);
    expectNoTempResidue();
  });

  test("writeModelHostState replaces a modelhost.pid symlink instead of following it", () => {
    prepareRuntimeDir();
    const outside = join(tmp, "outside-pid.txt");
    const recordPath = modelhostPidFile(resolved, KEY);
    writeFileSync(outside, "SENTINEL");
    symlinkSync(outside, recordPath);

    writeModelHostState(stateFor(4444), KEY, resolved);

    expect(readFileSync(outside, "utf8")).toBe("SENTINEL");
    expect(lstatSync(recordPath).isSymbolicLink()).toBe(false);
    expect(readModelHostState(KEY, resolved)?.pid).toBe(4444);
    expectNoTempResidue();
  });

  test("writeModelHostStarting replaces a modelhost.starting symlink instead of following it", () => {
    prepareRuntimeDir();
    const outside = join(tmp, "outside-starting.txt");
    const recordPath = modelhostStartingFile(resolved, KEY);
    const record = startingFor(5555);
    writeFileSync(outside, "SENTINEL");
    symlinkSync(outside, recordPath);

    writeModelHostStarting(record, KEY, resolved);

    expect(readFileSync(outside, "utf8")).toBe("SENTINEL");
    expect(lstatSync(recordPath).isSymbolicLink()).toBe(false);
    expect(readModelHostStarting(KEY, resolved)).toEqual(record);
    expectNoTempResidue();
  });

  test("writeModelHostState fails when modelhost.state is a directory without temp residue", () => {
    prepareRuntimeDir();
    mkdirSync(modelhostStateFile(resolved, KEY));

    expect(() => {
      writeModelHostState(stateFor(6666), KEY, resolved);
    }).toThrow();

    expectNoTempResidue();
  });
});
