// Part of #519: evict-idle text view names when held residents fall due
import type { NodeClient } from "@llamactl/remote";

import { workloadSchema, workloadStore } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as ResidencyModule from "../src/commands/residency.js";

import { EMPTY_GLOBALS, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const NOW_MS = 1_000_000_000;
const ENV_KEYS = ["LLAMACTL_WORKLOADS_DIR", "LLAMACTL_CONFIG", "DEV_STORAGE"] as const;

type EvictIdleKind = "modelrun" | "modelhost";
type EvictIdleRow = {
  workload: string;
  action: "would-evict" | "evicted" | "skipped";
  kind?: EvictIdleKind;
  idleSinceMs?: number;
  dueAtMs?: number;
  reason?: string;
  detail?: string;
};
type EvictIdleResult =
  | { ok: false; reason: string }
  | { ok: true; dryRun: boolean; windowSeconds: number; rows: EvictIdleRow[] };

type EvictIdleDeps = {
  getNodeClientByName: (node: string) => NodeClient;
  workloadsDir: string;
  now: () => Date;
};

type EvictScript = {
  dry: EvictIdleResult;
  wet?: EvictIdleResult;
};

type EvictRecording = {
  calls: string[];
  inputs: unknown[];
  nodes: string[];
  deps: EvictIdleDeps;
};

let tempDir = "";
let workloadsDir = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  setGlobals({ ...EMPTY_GLOBALS });
  tempDir = mkdtempSync(join(tmpdir(), "llamactl-evict-due-in-"));
  workloadsDir = join(tempDir, "workloads");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["LLAMACTL_WORKLOADS_DIR"] = workloadsDir;
  process.env["LLAMACTL_CONFIG"] = join(tempDir, "config-missing");
  process.env["DEV_STORAGE"] = join(tempDir, "dev");
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  resetGlobals();
  rmSync(tempDir, { recursive: true, force: true });
  tempDir = "";
  workloadsDir = "";
  savedEnv = {};
});

async function loadResidency(): Promise<typeof ResidencyModule> {
  const mod = (await import("../src/commands/residency.js").catch(() => ({}))) as Record<
    string,
    unknown
  >;
  expect(typeof mod["runResidency"]).toBe("function");
  return mod as unknown as typeof ResidencyModule;
}

function withCapturedIo<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const stdoutOrig = process.stdout.write.bind(process.stdout);
  const stderrOrig = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };

  return fn()
    .then((result) => ({ result, stdout, stderr }))
    .finally(() => {
      process.stdout.write = stdoutOrig;
      process.stderr.write = stderrOrig;
    });
}

function dryResult(rows: EvictIdleRow[]): EvictIdleResult {
  return { ok: true, dryRun: true, windowSeconds: 600, rows };
}

function wetResult(rows: EvictIdleRow[]): EvictIdleResult {
  return { ok: true, dryRun: false, windowSeconds: 600, rows };
}

function scriptedEvictIdle(script: EvictScript): EvictRecording {
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const nodes: string[] = [];
  const client = {
    residencyEvictIdle: {
      mutate: (input: unknown): Promise<unknown> => {
        calls.push("residencyEvictIdle.mutate");
        inputs.push(input);
        const mutateInput = input as { targets?: unknown };
        if (mutateInput.targets === undefined) return Promise.resolve(script.dry);
        return Promise.resolve(script.wet ?? wetResult([]));
      },
    },
  } as unknown as NodeClient;
  return {
    calls,
    inputs,
    nodes,
    deps: {
      getNodeClientByName: (node: string): NodeClient => {
        nodes.push(node);
        return client;
      },
      workloadsDir,
      now: (): Date => new Date(NOW_MS),
    },
  };
}

async function runEvictIdle(
  args: string[],
  script: EvictScript,
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  rec: EvictRecording;
}> {
  const residency = await loadResidency();
  const rec = scriptedEvictIdle(script);
  const captured = await withCapturedIo(() => residency.runResidency(args, rec.deps));
  return { code: captured.result, stdout: captured.stdout, stderr: captured.stderr, rec };
}

function writeRun(name: string): void {
  workloadStore.saveWorkload(
    workloadSchema.ModelRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name },
      spec: {
        node: "local",
        enabled: true,
        restartPolicy: "Always",
        target: { kind: "rel", value: `${name}/missing.gguf` },
      },
    }),
    workloadsDir,
  );
}

function lines(stdout: string): string[] {
  return stdout.split("\n");
}

describe("residency evict-idle due-in rendering", () => {
  test("D1: a NotDue skip names its remaining due-in duration", async () => {
    // kills: dropping dueAtMs from skipped NotDue rows, or using Date.now instead of deps.now.
    const rows: EvictIdleRow[] = [
      { workload: "w2", action: "skipped", reason: "NotDue", dueAtMs: NOW_MS + 90_000 },
    ];
    const { code, stdout, stderr } = await runEvictIdle(["evict-idle", "--node", "gpu1"], {
      dry: dryResult(rows),
    });

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(lines(stdout)).toContain("  w2  skipped  NotDue  due in 1m 30s");
  });

  test("D2: a MinResidency skip names its remaining due-in duration", async () => {
    // kills: treating MinResidency differently from NotDue when dueAtMs is in the future.
    const rows: EvictIdleRow[] = [
      { workload: "w3", action: "skipped", reason: "MinResidency", dueAtMs: NOW_MS + 30_000 },
    ];
    const { code, stdout, stderr } = await runEvictIdle(["evict-idle", "--node", "gpu1"], {
      dry: dryResult(rows),
    });

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(lines(stdout)).toContain("  w3  skipped  MinResidency  due in 30s");
  });

  test("D3: a wet run keeps due-in durations on skipped rows", async () => {
    // kills: rendering due-in only in the dry preview while dropping it from wet results.
    writeRun("w1");
    const dryRows: EvictIdleRow[] = [
      {
        workload: "w1",
        action: "would-evict",
        kind: "modelrun",
        idleSinceMs: NOW_MS - 660_000,
        dueAtMs: NOW_MS - 60_000,
      },
      { workload: "w2", action: "skipped", reason: "NotDue", dueAtMs: NOW_MS + 120_000 },
    ];
    const wetRows: EvictIdleRow[] = [
      { workload: "w1", action: "evicted", kind: "modelrun" },
      { workload: "w2", action: "skipped", reason: "NotDue", dueAtMs: NOW_MS + 120_000 },
    ];
    const { code, stdout, stderr, rec } = await runEvictIdle(
      ["evict-idle", "--node", "gpu1", "--yes"],
      { dry: dryResult(dryRows), wet: wetResult(wetRows) },
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(rec.inputs).toEqual([
      { node: "gpu1" },
      { node: "gpu1", targets: [{ workload: "w1", kind: "modelrun" }] },
    ]);
    expect(lines(stdout)).toContain("  w2  skipped  NotDue  due in 2m 0s");
    expect(lines(stdout)).toContain("  w1  evicted  modelrun");
  });

  test("G1: a NotDue skip without dueAtMs keeps the terse row", async () => {
    // kills: rendering a due-in suffix when the row carries no dueAtMs.
    const rows: EvictIdleRow[] = [{ workload: "w2", action: "skipped", reason: "NotDue" }];
    const { code, stdout, stderr } = await runEvictIdle(["evict-idle", "--node", "gpu1"], {
      dry: dryResult(rows),
    });

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(lines(stdout)).toContain("  w2  skipped  NotDue");
  });

  test("G2: dueAtMs at or before now does not render a due-in suffix", async () => {
    // kills: negative or zero durations surfacing as future due-in text.
    for (const dueAtMs of [NOW_MS, NOW_MS - 1_000]) {
      const rows: EvictIdleRow[] = [
        { workload: "w2", action: "skipped", reason: "NotDue", dueAtMs },
      ];
      const { code, stdout, stderr } = await runEvictIdle(["evict-idle", "--node", "gpu1"], {
        dry: dryResult(rows),
      });

      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(lines(stdout)).toContain("  w2  skipped  NotDue");
      expect(stdout).not.toContain("due in");
    }
  });

  test("G3: a past-due would-evict row keeps the terse action row", async () => {
    // kills: adding a due-in suffix to rows whose eviction is already due.
    writeRun("w1");
    const rows: EvictIdleRow[] = [
      {
        workload: "w1",
        action: "would-evict",
        kind: "modelrun",
        idleSinceMs: NOW_MS - 660_000,
        dueAtMs: NOW_MS - 60_000,
      },
    ];
    const { code, stdout, stderr } = await runEvictIdle(["evict-idle", "--node", "gpu1"], {
      dry: dryResult(rows),
    });

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(lines(stdout)).toContain("  w1  would-evict  modelrun");
    expect(stdout).not.toContain("due in");
  });

  test("G4: a StopRefused detail without dueAtMs keeps its column order", async () => {
    // kills: inserting an empty due-in column before a skip detail.
    const rows: EvictIdleRow[] = [
      {
        workload: "w1",
        action: "skipped",
        reason: "StopRefused",
        detail: "SessionsActive: s1",
      },
    ];
    const { code, stdout, stderr } = await runEvictIdle(["evict-idle", "--node", "gpu1"], {
      dry: dryResult(rows),
    });

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(lines(stdout)).toContain("  w1  skipped  StopRefused  SessionsActive: s1");
  });

  test("G5: --json preserves the scripted rows and numeric dueAtMs unchanged", async () => {
    // kills: reformatting dueAtMs into text in the machine-readable payload.
    const rows: EvictIdleRow[] = [
      { workload: "w2", action: "skipped", reason: "NotDue", dueAtMs: NOW_MS + 90_000 },
      {
        workload: "w1",
        action: "skipped",
        reason: "StopRefused",
        detail: "SessionsActive: s1",
      },
    ];
    const { code, stdout, stderr } = await runEvictIdle(
      ["evict-idle", "--node", "gpu1", "--json"],
      { dry: dryResult(rows) },
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    const parsed = JSON.parse(stdout) as {
      ok: boolean;
      dryRun: boolean;
      windowSeconds: number;
      rows: EvictIdleRow[];
    };
    expect(parsed).toEqual({ ok: true, dryRun: true, windowSeconds: 600, rows });
  });
});
