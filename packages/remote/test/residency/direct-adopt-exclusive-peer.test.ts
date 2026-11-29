/**
 * #517: adoption-time exclusive-group checks for direct residency starts. A
 * ready row may be adopted only when its target group is not corroborated by
 * an occupying peer; an ungrouped row adopted into a group must be re-walked
 * so its group is recorded instead of silently keeping the stale row. A
 * declared-exclusive adopt whose store cannot be listed fails closed.
 */
import type { ResidencyGroupDeclaration, ResidencyState } from "@llamactl/core/residency/lifecycle";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import {
  type DirectLifecycleOpts,
  runDirectResidencyStart,
} from "../../src/residency/direct-lifecycle.js";
import {
  openResidencyOperationStore,
  type ResidencyStateRecord,
} from "../../src/residency/store.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";

const NOW = 1_000_000_000;
const GROUP = "z13-large-gpu";
const OTHER = "other-gpu";
const NONEX: readonly ResidencyGroupDeclaration[] = [{ name: GROUP, exclusive: false }];

type SeedRow = { model: string; target: ResidencyState; group?: string };
type DirectDepResult = { ok: boolean; error?: string };
type DirectDep = (model: string) => Promise<DirectDepResult> | DirectDepResult;

let root = "";

const storePath = (): string => join(root, "ops.sqlite");

function seedPathTo(target: ResidencyState): ResidencyState[] {
  switch (target) {
    case "downloaded":
      return ["downloaded"];
    case "loading":
      return ["downloaded", "loading"];
    case "ready":
      return ["downloaded", "loading", "warming", "ready"];
    case "unavailable":
    case "warming":
    case "draining":
    case "unloading":
    case "failed":
      throw new Error(`no seed path to residency state ${target}`);
  }
}

function seed(rows: readonly SeedRow[], groups?: readonly ResidencyGroupDeclaration[]): void {
  const store = openResidencyOperationStore({ path: storePath() });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const row of rows) {
      for (const to of seedPathTo(row.target)) {
        const result = store.transitionResidencyState({
          fenceToken: fence.fenceToken,
          model: row.model,
          ...(to === "loading" && row.group !== undefined ? { group: row.group } : {}),
          to,
          expectedVersion: store.getResidencyState(row.model)?.version ?? 0,
          nowMs: NOW,
          ...(groups === undefined ? {} : { groups }),
        });
        expect(result.ok).toBe(true);
      }
    }
  } finally {
    store.close();
  }
}

function readState(model: string): ResidencyStateRecord | null {
  const store = openResidencyOperationStore({ path: storePath() });
  try {
    return store.getResidencyState(model);
  } finally {
    store.close();
  }
}

function countingDep(result: DirectDepResult): { dep: DirectDep; calls: () => number } {
  let calls = 0;
  return {
    dep: (): DirectDepResult => {
      calls += 1;
      return result;
    },
    calls: () => calls,
  };
}

function lifecycleOpts(
  lines: string[],
  overrides?: Partial<DirectLifecycleOpts>,
): DirectLifecycleOpts {
  return {
    storePath: storePath(),
    group: GROUP,
    isProvenDown: () => false,
    isRunning: () => false,
    log: (line) => lines.push(line),
    ...(overrides ?? {}),
  };
}

// Opens the real store but makes its residency listing throw, the way a
// corrupt or locked lifecycle table would.
function throwingListing(path: string): ReturnType<typeof openResidencyOperationStore> {
  const store = openResidencyOperationStore({ path });
  return Object.assign(store, {
    listResidencyStates: (): ResidencyStateRecord[] => {
      throw new Error("listing exploded");
    },
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-direct-adopt-exclusive-peer-"));
});

afterEach(() => {
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("direct residency start adoption exclusive peers", () => {
  test("AX1: re-target of a running ungrouped workload into an occupied group", async () => {
    seed([
      { model: "run-a", target: "ready" },
      { model: "qwen-prod", target: "ready", group: GROUP },
    ]);
    const seeded = readState("run-a");
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, { isRunning: (model) => model === "run-a" }),
    );

    expect(outcome.ran).toBe(false);
    if (!outcome.ran) {
      expect(outcome.detail).toBe(
        "residency lifecycle refused run-a start: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready",
      );
    }
    expect(counted.calls()).toBe(0);
    expect(readState("run-a")).toEqual(seeded);
    expect(readState("qwen-prod")?.state).toBe("ready");
    expect(lines.join("")).not.toContain("start kept ready");
  });

  test("AX2: a loading peer always occupies, even when the probe says down", async () => {
    seed(
      [
        { model: "z13-a", target: "ready", group: GROUP },
        { model: "z13-b", target: "loading", group: GROUP },
      ],
      NONEX,
    );
    const seededVersion = readState("z13-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "z13-a",
      counted.dep,
      lifecycleOpts(lines, { isRunning: () => true, isProvenDown: () => true }),
    );

    expect(outcome.ran).toBe(false);
    if (!outcome.ran) {
      expect(outcome.detail).toContain("ExclusiveGroupOccupied");
      expect(outcome.detail).toContain("held by z13-b in state loading");
    }
    expect(counted.calls()).toBe(0);
    expect(readState("z13-a")?.version).toBe(seededVersion);
  });

  test("AX3: a throwing isProvenDown is not proof", async () => {
    seed([
      { model: "run-a", target: "ready" },
      { model: "qwen-prod", target: "ready", group: GROUP },
    ]);
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, {
        isRunning: (model) => model === "run-a",
        isProvenDown: () => {
          throw new Error("probe");
        },
      }),
    );

    expect(outcome.ran).toBe(false);
    if (!outcome.ran) {
      expect(outcome.detail).toContain("ExclusiveGroupOccupied");
    }
    expect(counted.calls()).toBe(0);
  });

  test("AX5: the reported peer is the first corroborated occupant by model", async () => {
    seed(
      [
        { model: "b-peer", target: "ready", group: GROUP },
        { model: "a-peer", target: "loading", group: GROUP },
        { model: "run-a", target: "ready", group: GROUP },
      ],
      NONEX,
    );
    const seededVersion = readState("run-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });
    // The store lists by model already; reverse it so only the adopt-path sort
    // can put a-peer first, as exclusiveGroupLaunchRefusal does.
    const reversedListing = (path: string): ReturnType<typeof openResidencyOperationStore> => {
      const store = openResidencyOperationStore({ path });
      const list = store.listResidencyStates.bind(store);
      return Object.assign(store, {
        listResidencyStates: (): ResidencyStateRecord[] => list().reverse(),
      });
    };

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, {
        isRunning: (model) => model === "run-a",
        openStore: reversedListing,
      }),
    );

    expect(outcome.ran).toBe(false);
    if (!outcome.ran) {
      expect(outcome.detail).toBe(
        "residency lifecycle refused run-a start: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by a-peer in state loading",
      );
    }
    expect(counted.calls()).toBe(0);
    expect(readState("run-a")?.version).toBe(seededVersion);
  });

  test("AX6: an unlistable store refuses a grouped adopt (fails closed)", async () => {
    seed([{ model: "run-a", target: "ready", group: GROUP }]);
    const seededVersion = readState("run-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, {
        isRunning: (model) => model === "run-a",
        openStore: throwingListing,
      }),
    );

    expect(outcome.ran).toBe(false);
    if (!outcome.ran) {
      expect(outcome.detail).toBe(
        "residency lifecycle refused run-a: store unavailable (listing exploded)",
      );
    }
    expect(counted.calls()).toBe(0);
    expect(readState("run-a")?.version).toBe(seededVersion);
    expect(lines.join("")).not.toContain("start kept ready");
  });

  test("AX4: group drift re-records instead of adopting", async () => {
    seed([{ model: "run-a", target: "ready" }]);
    const seededVersion = readState("run-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, { isRunning: (model) => model === "run-a" }),
    );

    expect(outcome.ran).toBe(true);
    expect(counted.calls()).toBe(1);
    expect(readState("run-a")).toMatchObject({
      state: "ready",
      group: GROUP,
      version: seededVersion + 6,
    });
    expect(lines.join("")).not.toContain("start kept ready");
  });

  test("AG1: a proven-down ready peer does not block adoption", async () => {
    seed(
      [
        { model: "run-a", target: "ready", group: GROUP },
        { model: "qwen-prod", target: "ready", group: GROUP },
      ],
      NONEX,
    );
    const seededVersion = readState("run-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, {
        isRunning: (model) => model === "run-a",
        isProvenDown: (model) => model === "qwen-prod",
      }),
    );

    expect(outcome.ran).toBe(true);
    expect(counted.calls()).toBe(1);
    expect(lines.join("")).toContain(
      "[residency] lifecycle run-a start kept ready: host already running",
    );
    expect(readState("run-a")?.version).toBe(seededVersion);
  });

  test("AG2: an ungrouped start of an ungrouped row still adopts", async () => {
    seed([
      { model: "run-a", target: "ready" },
      { model: "qwen-prod", target: "ready", group: GROUP },
    ]);
    const seededVersion = readState("run-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, {
        group: undefined,
        isRunning: (model) => model === "run-a",
      }),
    );

    expect(outcome.ran).toBe(true);
    expect(counted.calls()).toBe(1);
    expect(lines.join("")).toContain(
      "[residency] lifecycle run-a start kept ready: host already running",
    );
    expect(readState("run-a")?.version).toBe(seededVersion);
  });

  test("AG2b: an ungrouped adopt never lists, so an unlistable store still adopts", async () => {
    seed([{ model: "run-a", target: "ready" }]);
    const seededVersion = readState("run-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, {
        group: undefined,
        isRunning: (model) => model === "run-a",
        openStore: throwingListing,
      }),
    );

    expect(outcome.ran).toBe(true);
    expect(counted.calls()).toBe(1);
    expect(lines.join("")).toContain(
      "[residency] lifecycle run-a start kept ready: host already running",
    );
    expect(readState("run-a")?.version).toBe(seededVersion);
  });

  test("AG3: a peer in a non-occupying state does not block", async () => {
    seed([
      { model: "run-a", target: "ready", group: GROUP },
      { model: "qwen-prod", target: "downloaded", group: GROUP },
    ]);
    const seededVersion = readState("run-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, { isRunning: (model) => model === "run-a" }),
    );

    expect(outcome.ran).toBe(true);
    expect(counted.calls()).toBe(1);
    expect(lines.join("")).toContain(
      "[residency] lifecycle run-a start kept ready: host already running",
    );
    expect(readState("run-a")?.version).toBe(seededVersion);
  });

  test("AG3b: a peer in another group does not block", async () => {
    seed(
      [
        { model: "run-a", target: "ready", group: GROUP },
        { model: "qwen-prod", target: "ready", group: OTHER },
      ],
      [
        { name: GROUP, exclusive: true },
        { name: OTHER, exclusive: true },
      ],
    );
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, { isRunning: (model) => model === "run-a" }),
    );

    expect(outcome.ran).toBe(true);
    expect(counted.calls()).toBe(1);
    expect(lines.join("")).toContain(
      "[residency] lifecycle run-a start kept ready: host already running",
    );
  });

  test("AG4: idempotent single-row re-start", async () => {
    seed([{ model: "z13-a", target: "ready", group: GROUP }]);
    const seededVersion = readState("z13-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "z13-a",
      counted.dep,
      lifecycleOpts(lines, { isRunning: () => true }),
    );

    expect(outcome.ran).toBe(true);
    expect(counted.calls()).toBe(1);
    expect(readState("z13-a")?.version).toBe(seededVersion);
    expect(lines.join("")).toContain(
      "[residency] lifecycle z13-a start kept ready: host already running",
    );
  });

  test("AG5: a non-exclusive group never refuses adoption", async () => {
    seed(
      [
        { model: "run-a", target: "ready", group: GROUP },
        { model: "qwen-prod", target: "ready", group: GROUP },
      ],
      NONEX,
    );
    const seededVersion = readState("run-a")?.version ?? 0;
    const lines: string[] = [];
    const counted = countingDep({ ok: true });

    const outcome = await runDirectResidencyStart(
      "run-a",
      counted.dep,
      lifecycleOpts(lines, { groups: NONEX, isRunning: () => true }),
    );

    expect(outcome.ran).toBe(true);
    expect(counted.calls()).toBe(1);
    expect(lines.join("")).toContain(
      "[residency] lifecycle run-a start kept ready: host already running",
    );
    expect(readState("run-a")?.version).toBe(seededVersion);
  });
});
