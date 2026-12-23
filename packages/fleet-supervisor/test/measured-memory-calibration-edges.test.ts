import {
  calibrateMeasuredEnvelope,
  type CalibrationSample,
  memoryCalibrationKey,
  type MemoryCalibrationKey,
  type MemoryReadStatus,
} from "@llamactl/core/resources/memory";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  measuredCalibrationStorePath,
  measuredMemoryCachePath,
  readMeasuredMemoryCalibration,
  readMeasuredMemoryCalibrationStrict,
  recordMeasuredMemoryCalibration,
} from "../src/measured-memory.js";
import { existsSync, mkdtempSync, rmSync } from "../src/safe-fs.js";

const key: MemoryCalibrationKey = {
  artifactRevision: "revision",
  engine: "llama.cpp",
  engineBuild: "build",
  ctx: 8192,
  kvType: "f16",
  speculative: { mode: "mtp" },
  prefillBatch: 512,
  concurrency: 1,
};
const sampleAt = 1_700_000_000_000;
const options = { minSamples: 1, overheadFraction: 0.25 };

function sample(
  at: number | null,
  processBytes: number | null = 1024,
  deviceBytes: number | null = 4096,
  status: MemoryReadStatus = "ok",
): CalibrationSample {
  return {
    status,
    source: "recorded",
    observedAtMs: at,
    processBytes,
    processDeviceBytes: deviceBytes,
    sharedDeviceBytes: 65536,
  };
}

function report(
  samples: CalibrationSample[],
): Parameters<typeof recordMeasuredMemoryCalibration>[0] {
  return { key, samples, options };
}

describe("measured calibration upsert tie-break and timestamp gate", () => {
  let dir: string;
  let path: string;
  let canonical: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "llamactl-calibration-edges-"));
    path = join(dir, "measured-calibrations.sqlite");
    canonical = memoryCalibrationKey(key)!;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a tie on timestamp keeps the larger envelope and refuses later weaker reports", () => {
    expect(
      recordMeasuredMemoryCalibration(report([sample(sampleAt, 1024, 4096)]), path),
    ).toMatchObject({ ok: true, recorded: true });
    expect(
      recordMeasuredMemoryCalibration(report([sample(sampleAt, 1024, 8192)]), path),
    ).toMatchObject({ ok: true, recorded: true });
    expect(readMeasuredMemoryCalibration(canonical, path)).toMatchObject({
      envelopeBytes: 11520,
      peakBytes: 9216,
      measuredAtMs: sampleAt,
    });
    expect(
      recordMeasuredMemoryCalibration(report([sample(sampleAt, 1024, 8192)]), path),
    ).toMatchObject({ ok: true, recorded: false });
    expect(
      recordMeasuredMemoryCalibration(report([sample(sampleAt, 1024, 4096)]), path),
    ).toMatchObject({ ok: true, recorded: false });
    expect(readMeasuredMemoryCalibration(canonical, path)).toMatchObject({
      envelopeBytes: 11520,
      peakBytes: 9216,
    });
  });

  test("a newer timestamp replaces the row even with a smaller envelope", () => {
    expect(
      recordMeasuredMemoryCalibration(report([sample(sampleAt, 1024, 8192)]), path),
    ).toMatchObject({ ok: true, recorded: true });
    expect(
      recordMeasuredMemoryCalibration(report([sample(sampleAt + 100, 1024, 0)]), path),
    ).toMatchObject({ ok: true, recorded: true });
    expect(readMeasuredMemoryCalibration(canonical, path)).toMatchObject({
      measuredAtMs: sampleAt + 100,
      envelopeBytes: 1280,
      peakBytes: 1024,
      sampleCount: 1,
    });
  });

  test("the timestamp gate refuses fractional and negative observations core alone accepts", () => {
    expect(recordMeasuredMemoryCalibration(report([sample(sampleAt + 0.5)]), path)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    // Core's own reading validation also rejects the negative observation, so
    // invalid-input here can come from core before the supervisor gate runs.
    expect(recordMeasuredMemoryCalibration(report([sample(-1)]), path)).toEqual({
      ok: false,
      reason: "invalid-input",
    });
    expect(
      calibrateMeasuredEnvelope({ key, samples: [sample(sampleAt + 0.5)], options }).known,
    ).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  test("unusable samples do not trip the timestamp gate", () => {
    const first = recordMeasuredMemoryCalibration(
      report([sample(sampleAt), sample(null, 1024, 4096, "unavailable")]),
      path,
    );
    expect(first).toMatchObject({ ok: true, recorded: true });
    if (first.ok) {
      expect(first.envelope.sampleCount).toBe(1);
    }
    // The stored envelope is unchanged, so the gate still accepts the report
    // even though the upsert itself is a no-op.
    expect(
      recordMeasuredMemoryCalibration(
        report([sample(sampleAt), { ...sample(null), processBytes: null }]),
        path,
      ),
    ).toMatchObject({ ok: true });
  });

  test("strict read distinguishes a store failure from a successful miss", () => {
    expect(() =>
      readMeasuredMemoryCalibrationStrict(canonical, join(dir, "absent.sqlite")),
    ).toThrow();
    expect(readMeasuredMemoryCalibration(canonical, join(dir, "absent.sqlite"))).toBeNull();

    expect(
      recordMeasuredMemoryCalibration(report([sample(sampleAt, 1024, 4096)]), path),
    ).toMatchObject({ ok: true, recorded: true });
    expect(readMeasuredMemoryCalibrationStrict("missing-key", path)).toBeNull();
    expect(readMeasuredMemoryCalibration("missing-key", path)).toBeNull();
    expect(readMeasuredMemoryCalibrationStrict(canonical, path)).toEqual({
      known: true,
      provenance: "measured",
      attribution: "process",
      key: canonical,
      sampleCount: 1,
      peakBytes: 5120,
      calibrationOverheadBytes: 1280,
      envelopeBytes: 6400,
      measuredAtMs: sampleAt,
    });
  });
});

describe("calibration store and cache path resolution", () => {
  test("measuredCalibrationStorePath joins the trimmed DEV_STORAGE home", () => {
    expect(measuredCalibrationStorePath({ DEV_STORAGE: "/srv/llamactl-home" })).toBe(
      "/srv/llamactl-home/measured-calibrations.sqlite",
    );
    expect(measuredCalibrationStorePath({ DEV_STORAGE: "  /srv/x  " })).toBe(
      "/srv/x/measured-calibrations.sqlite",
    );
  });

  test("measuredMemoryCachePath prefers the env override then $HOME then /tmp", () => {
    const originalOverride = process.env["LLAMACTL_MEASURED_MEMORY_PATH"];
    const originalHome = process.env["HOME"];
    try {
      Reflect.deleteProperty(process.env, "LLAMACTL_MEASURED_MEMORY_PATH");
      Reflect.deleteProperty(process.env, "HOME");
      expect(measuredMemoryCachePath()).toBe("/tmp/.llamactl/measured-memory.json");
      process.env["HOME"] = "/home/u";
      expect(measuredMemoryCachePath()).toBe("/home/u/.llamactl/measured-memory.json");
      process.env["LLAMACTL_MEASURED_MEMORY_PATH"] = "/override/measured.json";
      expect(measuredMemoryCachePath()).toBe("/override/measured.json");
    } finally {
      if (originalOverride === undefined) {
        Reflect.deleteProperty(process.env, "LLAMACTL_MEASURED_MEMORY_PATH");
      } else {
        process.env["LLAMACTL_MEASURED_MEMORY_PATH"] = originalOverride;
      }
      if (originalHome === undefined) {
        Reflect.deleteProperty(process.env, "HOME");
      } else {
        process.env["HOME"] = originalHome;
      }
    }
  });
});
