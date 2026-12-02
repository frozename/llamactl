// #519: evict-idle surfaces knob-scope warnings in text and JSON output.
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
  | { ok: false; reason: string; knobScopeWarnings?: string[] }
  | {
      ok: true;
      dryRun: boolean;
      windowSeconds: number;
      rows: EvictIdleRow[];
      knobScopeWarnings?: string[];
    };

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
  tempDir = mkdtempSync(join(tmpdir(), "llamactl-evict-idle-knob-scope-"));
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

function dryResult(rows: EvictIdleRow[], knobScopeWarnings?: string[]): EvictIdleResult {
  return {
    ok: true,
    dryRun: true,
    windowSeconds: 600,
    rows,
    ...(knobScopeWarnings === undefined ? {} : { knobScopeWarnings }),
  };
}

function wetResult(rows: EvictIdleRow[], knobScopeWarnings?: string[]): EvictIdleResult {
  return {
    ok: true,
    dryRun: false,
    windowSeconds: 600,
    rows,
    ...(knobScopeWarnings === undefined ? {} : { knobScopeWarnings }),
  };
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

describe("residency evict-idle knob-scope warnings", () => {
  test("C1: a dry text result prints each warning after the header", async () => {
    const rows: EvictIdleRow[] = [{ workload: "w2", action: "skipped", reason: "NotDue" }];

    const { code, stdout, stderr } = await runEvictIdle(["evict-idle", "--node", "local"], {
      dry: dryResult(rows, ["W1", "W2"]),
    });

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      "Idle eviction (dry run): window 600s\n" +
        "Warning: W1\n" +
        "Warning: W2\n" +
        "  w2  skipped  NotDue\n",
    );
  });

  test("C2: --json carries knobScopeWarnings in the machine-readable result", async () => {
    const rows: EvictIdleRow[] = [{ workload: "w2", action: "skipped", reason: "NotDue" }];

    const { code, stdout, stderr } = await runEvictIdle(
      ["evict-idle", "--node", "local", "--json"],
      { dry: dryResult(rows, ["W1", "W2"]) },
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({
      ok: true,
      dryRun: true,
      windowSeconds: 600,
      rows,
      knobScopeWarnings: ["W1", "W2"],
    });
  });

  test("C3: an ok:false dry result prints the refusal before its warnings", async () => {
    const { code, stdout, stderr } = await runEvictIdle(["evict-idle", "--node", "local"], {
      dry: { ok: false, reason: "Disabled", knobScopeWarnings: ["W1"] },
    });

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency evict-idle: Disabled\nWarning: W1\n");
  });

  test("C4: a wet text result prints each warning after the header", async () => {
    writeRun("w1");
    const dryRows: EvictIdleRow[] = [
      {
        workload: "w1",
        action: "would-evict",
        kind: "modelrun",
        idleSinceMs: NOW_MS - 660_000,
        dueAtMs: NOW_MS - 60_000,
      },
    ];
    const wetRows: EvictIdleRow[] = [{ workload: "w1", action: "evicted", kind: "modelrun" }];

    const { code, stdout, stderr } = await runEvictIdle(
      ["evict-idle", "--node", "local", "--yes"],
      { dry: dryResult(dryRows), wet: wetResult(wetRows, ["W1"]) },
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      "Idle eviction: window 600s\n" + "Warning: W1\n" + "  w1  evicted  modelrun\n",
    );
  });

  test("C6: an ok:false wet result prints the refusal before its warnings", async () => {
    writeRun("w1");
    const dryRows: EvictIdleRow[] = [
      {
        workload: "w1",
        action: "would-evict",
        kind: "modelrun",
        idleSinceMs: NOW_MS - 660_000,
        dueAtMs: NOW_MS - 60_000,
      },
    ];

    const { code, stdout, stderr, rec } = await runEvictIdle(
      ["evict-idle", "--node", "local", "--yes"],
      {
        dry: dryResult(dryRows),
        wet: { ok: false, reason: "NotServingNode", knobScopeWarnings: ["W1"] },
      },
    );

    expect(rec.calls).toEqual(["residencyEvictIdle.mutate", "residencyEvictIdle.mutate"]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency evict-idle: NotServingNode\nWarning: W1\n");
  });

  test("C5: results without the field print no warnings and omit the JSON key", async () => {
    const rows: EvictIdleRow[] = [{ workload: "w2", action: "skipped", reason: "NotDue" }];

    const text = await runEvictIdle(["evict-idle", "--node", "local"], {
      dry: dryResult(rows),
    });
    expect(text.code).toBe(0);
    expect(text.stdout).not.toContain("Warning:");

    const json = await runEvictIdle(["evict-idle", "--node", "local", "--json"], {
      dry: dryResult(rows),
    });
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
    expect("knobScopeWarnings" in parsed).toBe(false);
  });
});
