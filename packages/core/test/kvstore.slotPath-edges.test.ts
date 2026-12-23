import { describe, expect, test } from "bun:test";

import {
  canonicalSlotDir,
  parseAbsoluteSlotSavePath,
  parseSlotSavePathFromCommand,
  resolveSlotSavePathArgs,
  SLOT_SAVE_PATH_AUTO,
} from "../src/kvstore/index.js";

describe("kvstore.slotPath edges", () => {
  // R1: resolveSlotSavePathArgs must copy extraArgs, never mutate the caller's array.
  test("R1: does not mutate the input args array", () => {
    const input = ["--slot-save-path", SLOT_SAVE_PATH_AUTO];
    const result = resolveSlotSavePathArgs(input, "/tmp/runtime", "workload-a");
    expect(result.slotSavePath).toBe("/tmp/runtime/kvstore/slots/workload-a");
    expect(result.args).not.toBe(input);
    expect(input).toEqual(["--slot-save-path", SLOT_SAVE_PATH_AUTO]);
  });

  // R3: a relative value after the two-token flag resolves to null and leaves args untouched.
  test("R3: relative value after the separate flag resolves to null", () => {
    const result = resolveSlotSavePathArgs(["--slot-save-path", "rel/slots"], "/tmp/runtime", "w");
    expect(result.slotSavePath).toBeNull();
    expect(result.args).toEqual(["--slot-save-path", "rel/slots"]);
  });

  // R4: the flag with no following value resolves to null without throwing.
  test("R4: trailing --slot-save-path with no value resolves to null", () => {
    const result = resolveSlotSavePathArgs(["--slot-save-path"], "/tmp/runtime", "workload-a");
    expect(result.slotSavePath).toBeNull();
    expect(result.args).toEqual(["--slot-save-path"]);
  });

  // R6: workload validation runs even when no slot-save-path flag is present.
  test("R6: invalid workload throws even without the flag", () => {
    expect(() => resolveSlotSavePathArgs(["--foo", "bar"], "/tmp/runtime", "sub/dir")).toThrow();
    expect(() => resolveSlotSavePathArgs(["--foo", "bar"], "/tmp/runtime", "..")).toThrow();
  });

  // C1: canonicalSlotDir rejects path separators in workload names.
  test("C1: canonicalSlotDir rejects workloads with separators", () => {
    expect(() => canonicalSlotDir("/tmp/runtime", "sub/dir")).toThrow();
    expect(() => canonicalSlotDir("/tmp/runtime", "a\\b")).not.toThrow();
  });

  // P3: only absolute values survive the legacy parser.
  test("P3: legacy parser rejects relative values", () => {
    expect(parseAbsoluteSlotSavePath(["--slot-save-path", "rel/slots"])).toBeNull();
    expect(parseAbsoluteSlotSavePath(["--slot-save-path=rel/slots"])).toBeNull();
  });

  // P4: the legacy parser takes the first matching flag, scanning left to right.
  test("P4: legacy parser returns the first flag occurrence", () => {
    const args = ["--slot-save-path", "/first", "--slot-save-path", "/second"];
    expect(parseAbsoluteSlotSavePath(args)).toBe("/first");
  });

  // K4: the command-string parser only matches a standalone flag token.
  test("K4a: command parser ignores a flag glued to a command prefix", () => {
    expect(parseSlotSavePathFromCommand("x--slot-save-path /tmp/leak")).toBeNull();
  });

  test("K4b: command parser ignores a flag glued to another option name", () => {
    expect(parseSlotSavePathFromCommand("--foo--slot-save-path=/tmp/leak")).toBeNull();
  });

  test("K4c: command parser matches a standalone flag token", () => {
    expect(parseSlotSavePathFromCommand("--slot-save-path /tmp/ok")).toBe("/tmp/ok");
  });
});
