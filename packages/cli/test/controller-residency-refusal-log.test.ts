import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  RECONCILE_ERROR_REMINDER_MS,
  type ReconcileErrorLog,
  reduceReconcileReportLog,
  runController,
} from "../src/commands/controller.js";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const T0_ISO = "2026-12-01T10:00:00.000Z";
const PASS_MS = 10_000;

type ReportList = Parameters<typeof reduceReconcileReportLog>[1];
type Report = ReportList[number];
type LogLines = ReturnType<typeof reduceReconcileReportLog>["lines"];

function minResMsg(target: string, readyFor: number, min: number, retryIn: number): string {
  return `refusing to evict '${target}': it has been ready for ${String(readyFor)}s, under the node's minResidencySeconds of ${String(min)}; retry in ${String(retryIn)}s; no eviction, stop, or start was attempted`;
}

function cooldownMsg(target: string, ago: number, cd: number, retryIn: number): string {
  return `refusing to evict '${target}': the node's last profile switch was ${String(ago)}s ago, under the node's switchCooldownSeconds of ${String(cd)}; retry in ${String(retryIn)}s; no eviction, stop, or start was attempted`;
}

function minResCountdown(pass: number, target = "qwen-old", min = 600): string {
  return minResMsg(target, 3 + 10 * pass, min, min - 3 - 10 * pass);
}

function cooldownCountdown(pass: number, target = "qwen-old", cooldown = 600): string {
  return cooldownMsg(target, 3 + 10 * pass, cooldown, cooldown - 3 - 10 * pass);
}

function refusalReport(error: string, kind: "ModelRun" | "ModelHost" = "ModelRun"): Report {
  return { kind, name: "qwen-new", node: "local", action: "pending", error };
}

function countdownPasses(
  errorAt: (pass: number) => string,
  count: number,
  kind: "ModelRun" | "ModelHost" = "ModelRun",
): { reports: ReportList; atMs: number }[] {
  return Array.from({ length: count }, (_, i) => ({
    reports: [refusalReport(errorAt(i), kind)],
    atMs: T0 + i * PASS_MS,
  }));
}

function runPasses(passes: { reports: ReportList; atMs: number }[]): LogLines[] {
  let state: ReconcileErrorLog = new Map();
  return passes.map(({ reports, atMs }) => {
    const step = reduceReconcileReportLog(state, reports, atMs);
    state = step.nextState;
    return step.lines;
  });
}

const spies: { mockRestore: () => void }[] = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("residency refusal countdown folding", () => {
  it("R1 folds a changing minResidencySeconds eviction countdown into one warning", () => {
    const lines = runPasses(countdownPasses((i) => minResCountdown(i), 6));

    expect(lines[0]).toEqual([
      {
        stream: "stderr",
        text: `[${T0_ISO}] WARN modelrun/qwen-new on local: pending error=${minResCountdown(0)}`,
      },
    ]);
    expect(lines.slice(1).flat()).toEqual([]);
  });

  it("R2 folds a changing switchCooldownSeconds eviction countdown into one warning", () => {
    const lines = runPasses(countdownPasses((i) => cooldownCountdown(i), 6));

    expect(lines[0]).toEqual([
      {
        stream: "stderr",
        text: `[${T0_ISO}] WARN modelrun/qwen-new on local: pending error=${cooldownCountdown(0)}`,
      },
    ]);
    expect(lines.slice(1).flat()).toEqual([]);
  });

  it("R3 folds a changing ModelHost minResidencySeconds countdown into one warning", () => {
    const lines = runPasses(countdownPasses((i) => minResCountdown(i), 6, "ModelHost"));

    expect(lines[0]).toEqual([
      {
        stream: "stderr",
        text: `[${T0_ISO}] WARN modelhost/qwen-new on local: pending error=${minResCountdown(0)}`,
      },
    ]);
    expect(lines.slice(1).flat()).toEqual([]);
  });

  it("R4 uses the current countdown in the ten-minute reminder", () => {
    const reminderPass = RECONCILE_ERROR_REMINDER_MS / PASS_MS;
    const lines = runPasses(
      countdownPasses((i) => minResCountdown(i, "qwen-old", 3600), reminderPass + 1),
    );

    const logged = lines.flatMap((pass, i) => (pass.length > 0 ? [i] : []));
    expect(logged).toEqual([0, reminderPass]);
    expect(lines[reminderPass]).toEqual([
      {
        stream: "stderr",
        text: `[2026-12-01T10:10:00.000Z] WARN modelrun/qwen-new on local: still failing (${String(reminderPass + 1)} passes since ${T0_ISO}) error=${minResCountdown(reminderPass, "qwen-old", 3600)}`,
      },
    ]);
  });

  it("R5 counts every folded refusal pass in the recovery line", () => {
    const healthy: Report = {
      kind: "ModelRun",
      name: "qwen-new",
      node: "local",
      action: "unchanged",
    };
    const lines = runPasses([
      ...countdownPasses((i) => minResCountdown(i), 4),
      { reports: [healthy], atMs: T0 + 4 * PASS_MS },
    ]);

    expect(lines[4]).toEqual([
      {
        stream: "stderr",
        text: "[2026-12-01T10:00:40.000Z] modelrun/qwen-new on local: recovered after 4 failed pass(es)",
      },
      {
        stream: "stdout",
        text: "[2026-12-01T10:00:40.000Z] modelrun/qwen-new on local: unchanged",
      },
    ]);
  });

  it("R6 documents countdown folding in controller help", async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const stdout = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    spies.push(stdout, stderr);

    expect(await runController(["--help"])).toBe(0);
    expect(stdoutChunks.join("").replaceAll(/\s+/g, " ")).toContain(
      "an evict refusal under minResidencySeconds or switchCooldownSeconds counts as the same message while only its countdown changes",
    );
  });
});

describe("residency refusal folding guards", () => {
  it("G1 logs again when minResidencySeconds changes", () => {
    const first = minResMsg("qwen-old", 3, 600, 597);
    const second = minResMsg("qwen-old", 13, 900, 887);
    const lines = runPasses([
      { reports: [refusalReport(first)], atMs: T0 },
      { reports: [refusalReport(second)], atMs: T0 + PASS_MS },
    ]);

    expect(lines[1]).toEqual([
      {
        stream: "stderr",
        text: `[2026-12-01T10:00:10.000Z] WARN modelrun/qwen-new on local: pending error=${second}`,
      },
    ]);
  });

  it("G2 logs again when the eviction victim changes", () => {
    const first = minResMsg("qwen-old", 3, 600, 597);
    const second = minResMsg("qwen-other", 13, 600, 587);
    const lines = runPasses([
      { reports: [refusalReport(first)], atMs: T0 },
      { reports: [refusalReport(second)], atMs: T0 + PASS_MS },
    ]);

    expect(lines[1]).toEqual([
      {
        stream: "stderr",
        text: `[2026-12-01T10:00:10.000Z] WARN modelrun/qwen-new on local: pending error=${second}`,
      },
    ]);
  });

  it("G3 logs again when the refusal changes from min residency to cooldown", () => {
    const first = minResMsg("qwen-old", 3, 600, 597);
    const second = cooldownMsg("qwen-old", 13, 600, 587);
    const lines = runPasses([
      { reports: [refusalReport(first)], atMs: T0 },
      { reports: [refusalReport(second)], atMs: T0 + PASS_MS },
    ]);

    expect(lines[1]).toEqual([
      {
        stream: "stderr",
        text: `[2026-12-01T10:00:10.000Z] WARN modelrun/qwen-new on local: pending error=${second}`,
      },
    ]);
  });

  it("G4 does not fold changing digits in an unrelated error", () => {
    const first = "target admission refused for 'x' (budget 12 GiB): need 14 GiB";
    const second = "target admission refused for 'x' (budget 12 GiB): need 15 GiB";
    const lines = runPasses([
      { reports: [refusalReport(first)], atMs: T0 },
      { reports: [refusalReport(second)], atMs: T0 + PASS_MS },
    ]);

    expect(lines[0]).toEqual([
      {
        stream: "stderr",
        text: `[${T0_ISO}] WARN modelrun/qwen-new on local: pending error=${first}`,
      },
    ]);
    expect(lines[1]).toEqual([
      {
        stream: "stderr",
        text: `[2026-12-01T10:00:10.000Z] WARN modelrun/qwen-new on local: pending error=${second}`,
      },
    ]);
  });

  it("G5 still logs an identical unknown-residency refusal only once", () => {
    const error =
      "refusing to evict 'qwen-old': its residency readiness could not be verified (store locked); no eviction, stop, or start was attempted";
    const lines = runPasses(countdownPasses(() => error, 3));

    expect(lines[0]).toEqual([
      {
        stream: "stderr",
        text: `[${T0_ISO}] WARN modelrun/qwen-new on local: pending error=${error}`,
      },
    ]);
    expect(lines.slice(1).flat()).toEqual([]);
  });

  it("G6 pins the remote eviction refusal text contract", () => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Path is a fixed repo source file next to this package.
    const source = readFileSync(
      join(import.meta.dir, "../../remote/src/workload/apply.ts"),
      "utf8",
    );

    for (const fragment of [
      "refusing to evict '${refusal.target}': ${refusal.why}; no eviction, stop, or start was attempted",
      "it has been ready for ${readyForS}s, under the node's minResidencySeconds of ",
      "${String(min)}; retry in ${retryInS}s",
      "the node's last profile switch was ${agoS}s ago, under the node's ",
      "switchCooldownSeconds of ${String(cooldown)}; retry in ${retryInS}s",
    ]) {
      expect(source).toContain(fragment);
    }
  });
});
