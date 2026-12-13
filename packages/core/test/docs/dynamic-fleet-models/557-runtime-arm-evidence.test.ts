import { expect, test } from "bun:test";
import { join } from "node:path";

import { readFileSync } from "../../../src/safe-fs.js";
import { doc, REPO } from "./helpers.js";

const results = "bench-results/z13-runtime-arms-2026-11.json";

interface Run {
  arm: string;
  accepted: number | null;
  attempted: number | null;
  phase_wall_seconds?: number;
  verified_tasks_per_hour: number | null;
  guard_disabled_marker: boolean;
  stability: { restarts_attempted: number; requests: number; errors: number };
}

test("#557 retains aborted runs and derives verified rates from coding wall time", () => {
  expect(doc).toContain(results);
  const runs = JSON.parse(readFileSync(join(REPO, results), "utf8")) as Run[];
  expect(new Set(runs.map((run) => run.arm)).size).toBe(30);
  expect(runs.find((run) => run.arm === "G-V1")).toMatchObject({ attempted: 3, accepted: 0 });
  expect(runs.find((run) => run.arm === "D-O1")).toMatchObject({ attempted: null, accepted: null });
  for (const run of runs) {
    if (run.accepted === null) {
      expect(run.verified_tasks_per_hour).toBeNull();
      continue;
    }
    expect(run.phase_wall_seconds).toBeGreaterThan(0);
    expect(run.verified_tasks_per_hour).toBeCloseTo(
      (3600 * run.accepted) / Number(run.phase_wall_seconds),
      6,
    );
  }
});

test("#557 separates the three short tuning screens from restart qualification", () => {
  const runs = JSON.parse(readFileSync(join(REPO, results), "utf8")) as Run[];
  for (const arm of ["D-O2-T00.w4", "M-V1-T06.w4", "G-H1-T03.w4"]) {
    expect(runs.find((run) => run.arm === arm)).toMatchObject({
      accepted: 9,
      attempted: 9,
      guard_disabled_marker: true,
      stability: { requests: 10, errors: 0, restarts_attempted: 0 },
    });
  }
});
