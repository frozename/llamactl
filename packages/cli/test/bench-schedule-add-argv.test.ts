import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import * as benchCmd from "../src/commands/bench.js";
import {
  __resetBenchScheduleTestSeams,
  __setBenchScheduleTestSeams,
} from "../src/commands/bench-schedule.js";
import { getGlobals, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { captureProcessStreams, requireRecord } from "./helpers.js";

interface LoopStatusShape {
  running: boolean;
  tickIntervalMs: number;
  lastTickAt: string | null;
  nextTickAt: string | null;
  inflight: boolean;
  recent: unknown[];
}

interface FakeScheduleCaller {
  benchScheduleList: () => Promise<unknown[]>;
  benchScheduleAdd: (input: unknown) => Promise<unknown[]>;
  benchScheduleRemove: (input: unknown) => Promise<unknown[]>;
  benchScheduleToggle: (input: unknown) => Promise<unknown[]>;
  benchSchedulerStatus: () => Promise<LoopStatusShape>;
  benchSchedulerStart: (input?: unknown) => Promise<LoopStatusShape>;
  benchSchedulerStop: () => Promise<LoopStatusShape>;
  benchSchedulerKick: () => Promise<LoopStatusShape>;
}

type SeamCaller = NonNullable<Parameters<typeof __setBenchScheduleTestSeams>[0]["caller"]>;

const IDLE_LOOP: LoopStatusShape = {
  running: false,
  tickIntervalMs: 60_000,
  lastTickAt: null,
  nextTickAt: null,
  inflight: false,
  recent: [],
};

function installFakeCaller(): { add: unknown[] } {
  const calls = { add: [] as unknown[] };
  const caller: FakeScheduleCaller = {
    benchScheduleList: () => Promise.resolve([]),
    benchScheduleAdd: (input) => {
      calls.add.push(input);
      return Promise.resolve([]);
    },
    benchScheduleRemove: () => Promise.resolve([]),
    benchScheduleToggle: () => Promise.resolve([]),
    benchSchedulerStatus: () => Promise.resolve(IDLE_LOOP),
    benchSchedulerStart: () => Promise.resolve(IDLE_LOOP),
    benchSchedulerStop: () => Promise.resolve(IDLE_LOOP),
    benchSchedulerKick: () => Promise.resolve(IDLE_LOOP),
  };
  __setBenchScheduleTestSeams({ caller: caller as unknown as SeamCaller });
  return calls;
}

const PREFIX = ["schedule", "add", "s1", "--rel", "r", "--every", "1h"];
const SUITE = ["--kind", "suite", "--suite", "perf-quick"];

describe("#521 bench schedule add argv", () => {
  beforeEach(() => {
    setGlobals({ ...getGlobals(), nodeName: "gpu1" });
  });

  afterEach(() => {
    resetGlobals();
    __resetBenchScheduleTestSeams();
  });

  test("R1 refuses repeated --ctx", async () => {
    // Kills: a repeated --ctx silently overwriting the earlier context size.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, ...SUITE, "--ctx", "4096", "--ctx", "8192"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("bench schedule add: --ctx given more than once");
    expect(calls.add).toHaveLength(0);
  });

  test("R2 refuses repeated --quant", async () => {
    // Kills: a repeated --quant silently overwriting the earlier quant label.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, ...SUITE, "--quant=Q4_K_M", "--quant=Q8_0"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("bench schedule add: --quant given more than once");
    expect(calls.add).toHaveLength(0);
  });

  test("R3 refuses repeated --rel", async () => {
    // Kills: a repeated --rel silently overwriting the earlier model ref.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, "--rel", "r2"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("bench schedule add: --rel given more than once");
    expect(calls.add).toHaveLength(0);
  });

  test("R4 refuses a valued flag consuming --kind as its value", async () => {
    // Kills: --rel treating the next option token as its missing value.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench(["schedule", "add", "s1", "--every", "1h", "--rel", "--kind", "suite"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("bench schedule add: Missing value for --rel");
    expect(calls.add).toHaveLength(0);
  });

  test("R5 refuses a valued flag consuming --ctx as its value", async () => {
    // Kills: --quant reporting a label validation error instead of its missing value.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, ...SUITE, "--quant", "--ctx", "4096"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("bench schedule add: Missing value for --quant");
    expect(calls.add).toHaveLength(0);
  });

  test("R6 refuses positional arguments after an attached --flags value", async () => {
    // Kills: launch-flag tokens leaking into positional arguments and being ignored.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, ...SUITE, "--flags=--ctx-size", "4096", "-fa"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("bench schedule add: unexpected argument '4096'");
    expect(calls.add).toHaveLength(0);
  });

  test("R7 refuses an unknown --kind value", async () => {
    // Kills: the unchecked cast that accepts any string as a schedule kind.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, "--kind", "bogus"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("bench schedule add: --kind must be one of preset, suite");
    expect(calls.add).toHaveLength(0);
  });

  test("R8 refuses an empty attached --kind value", async () => {
    // Kills: an empty --kind falling back to a preset schedule instead of failing.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, "--kind="]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("bench schedule add: --kind must be one of preset, suite");
    expect(calls.add).toHaveLength(0);
  });

  test("G1 forwards attached --flags with --quant and --ctx", async () => {
    // Kills: misreading the attached --flags value as consuming the next scheduler flag.
    const calls = installFakeCaller();
    const { result } = await captureProcessStreams(() =>
      benchCmd.runBench([
        ...PREFIX,
        ...SUITE,
        "--flags=-ngl 99",
        "--quant",
        "Q4_K_M",
        "--ctx",
        "4096",
      ]),
    );
    expect(result).toBe(0);
    expect(calls.add).toHaveLength(1);
    const input = requireRecord(calls.add[0]);
    expect(input["flags"]).toEqual(["-ngl", "99"]);
    expect(input["quant"]).toBe("Q4_K_M");
    expect(input["ctx"]).toBe(4096);
  });

  test("G2 accepts the id after option flags", async () => {
    // Kills: requiring the schedule id to be argv's first token.
    const calls = installFakeCaller();
    const { result } = await captureProcessStreams(() =>
      benchCmd.runBench(["schedule", "add", "--rel", "r", "s1", "--every", "1h"]),
    );
    expect(result).toBe(0);
    expect(calls.add).toHaveLength(1);
    const input = requireRecord(calls.add[0]);
    expect(input["id"]).toBe("s1");
  });

  test("G3 keeps refusing a space-separated --flags value that starts with a dash", async () => {
    // Kills: dropping the attached-value requirement for dash-leading launch flags.
    const calls = installFakeCaller();
    const { result, stderr } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, ...SUITE, "--flags", "-ngl", "99"]),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("--flags must be attached with '='");
    expect(calls.add).toHaveLength(0);
  });

  test("G4 forwards an explicit preset kind", async () => {
    // Kills: kind validation rejecting the explicit preset form.
    const calls = installFakeCaller();
    const { result } = await captureProcessStreams(() =>
      benchCmd.runBench([...PREFIX, "--kind", "preset"]),
    );
    expect(result).toBe(0);
    expect(calls.add).toHaveLength(1);
    const input = requireRecord(calls.add[0]);
    expect(input["kind"]).toBe("preset");
  });
});
