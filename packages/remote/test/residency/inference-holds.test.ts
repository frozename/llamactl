import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { InferenceHolds } from "../../src/residency/inference-holds.js";

import { createDurableInferenceHolds } from "../../src/residency/inference-holds.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { renameSync } from "../../src/safe-fs.js";

function fixture(): { path: string; open: () => InferenceHolds; cleanup: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "llamactl-inference-holds-"));
  const path = join(directory, "transition.db");
  openResidencyOperationStore({ path }).close();
  return {
    path,
    open: (): InferenceHolds =>
      createDurableInferenceHolds({ path, verifyJournal: () => undefined }),
    cleanup: (): void => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("normal stores stay at schema one, and managed holds advance it without excluding active peers", () => {
  const { path, open, cleanup } = fixture();
  try {
    const db = new Database(path, { readonly: true });
    try {
      const version = db.query("SELECT version FROM schema_version");
      expect(version.get()).toEqual({ version: 1 });
      const first = open();
      const receipt = first.begin("victim");
      const peer = first.begin("victim");
      expect(receipt).toBeDefined();
      expect(peer).toBeDefined();
      expect(version.get()).toEqual({ version: 2 });
      expect(first.state("victim")).toBe("current");

      const reopened = open();
      expect(reopened.state("victim")).toBe("prior");
      expect(reopened.begin("victim")).toBeUndefined();
      expect(reopened.state("other")).toBe("clear");
      expect(reopened.begin("other")?.confirmCompletion()).toBe(true);
      expect(receipt?.confirmCompletion()).toBe(true);
      expect(receipt?.confirmCompletion()).toBe(false);
      expect(reopened.state("victim")).toBe("prior");
      expect(peer?.confirmCompletion()).toBe(true);
      expect(reopened.state("victim")).toBe("clear");
      expect(reopened.begin("victim")?.confirmCompletion()).toBe(true);
      openResidencyOperationStore({ path, requireExisting: true }).close();
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test("unknown journal identity blocks holds and settlement without discarding a receipt", () => {
  const { path, cleanup } = fixture();
  try {
    let mismatch = false;
    const holds = createDurableInferenceHolds({
      path,
      verifyJournal: () => (mismatch ? "ManagedTransitionJournalMismatch" : undefined),
    });
    const receipt = holds.begin("victim");
    expect(receipt).toBeDefined();
    mismatch = true;
    expect(holds.state("victim")).toBe("unknown");
    expect(holds.begin("other")).toBeUndefined();
    expect(receipt?.confirmCompletion()).toBe(false);
    mismatch = false;
    expect(holds.state("victim")).toBe("current");
    renameSync(path, path + ".offline");
    expect(holds.state("victim")).toBe("unknown");
    expect(holds.begin("other")).toBeUndefined();
    expect(receipt?.confirmCompletion()).toBe(false);
    expect(() => new Database(path, { readonly: true })).toThrow();
  } finally {
    cleanup();
  }
});

test("a subprocess killed during the owner engine dial leaves a durable workload hold", async () => {
  const { path, open, cleanup } = fixture();
  const importPath = (module: string): string => JSON.stringify(new URL(module, import.meta.url));
  const program = `
    import { createResidencyLeases, setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
    import { createDurableInferenceHolds } from ${importPath("../../src/residency/inference-holds.js")};
    import { createOwnerAdmission } from ${importPath("../../src/residency/owner-admission.js")};
    setResidencyLeaseRegistry(createResidencyLeases());
    const inferenceHolds = createDurableInferenceHolds({
      path: ${JSON.stringify(path)},
      verifyJournal: () => undefined,
    });
    const gate = createOwnerAdmission([{
      name: "fixture", foregroundPorts: [18200], backgroundPorts: [18210],
      foregroundConcurrency: 2, maxQueued: 4, maxQueueWaitMs: 1000,
      starvationBoundMs: 1000, maxQueuedBytes: 65536, maxPerPrincipal: 4,
    }], { inferenceHolds });
    await gate.forward({
      target: "http://127.0.0.1:18200/v1/chat/completions",
      deadlineMs: Date.now() + 5000,
      workload: "victim",
      body: "{}",
      clientSignal: new AbortController().signal,
      principal: { bearer: null },
      send: async () => {
        await Bun.write(Bun.stdout, "engine dial reached\\n");
        process.kill(process.pid, "SIGKILL");
      },
    });
  `;
  const child = Bun.spawn([process.execPath, "-e", program], {
    cwd: import.meta.dirname,
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(stdout).toBe("engine dial reached\n");
    expect(child.signalCode).toBe("SIGKILL");
    const reopened = open();
    expect(reopened.state("victim")).toBe("prior");
    expect(reopened.begin("victim")).toBeUndefined();
    expect(reopened.state("unrelated")).toBe("clear");
    expect(reopened.begin("unrelated")?.confirmCompletion()).toBe(true);
  } finally {
    child.kill();
    await child.exited;
    cleanup();
  }
});

test("resolving prior holds deletes only prior rows and writes an audit row with the reason", () => {
  const { path, open, cleanup } = fixture();
  try {
    const first = open();
    const receipt = first.begin("victim", "metal", {
      pid: 4242,
      birthId: "darwin:1:0",
      startTimeMs: 1_700_000_000_000,
      executable: "/opt/llama.cpp/llama-server",
      processGroupId: 4242,
      processGroupScope: "darwin",
    });
    expect(receipt).toBeDefined();
    expect(receipt?.holdId).toBeString();
    const reopened = open();
    const resolvePrior = reopened.resolvePrior?.bind(reopened);
    expect(resolvePrior).toBeDefined();
    expect(reopened.state("victim")).toBe("prior");
    expect(reopened.recordedGenerations?.("victim")).toEqual([
      {
        pid: 4242,
        birthId: "darwin:1:0",
        startTimeMs: 1_700_000_000_000,
        executable: "/opt/llama.cpp/llama-server",
        processGroupId: 4242,
        processGroupScope: "darwin",
      },
    ]);

    const resolved = resolvePrior!("victim", "operator verified idle", {
      verification: { engineGeneration: "unchanged", idleReads: 3 },
    });
    expect(resolved).toMatchObject({ deleted: 1 });
    expect(reopened.state("victim")).toBe("clear");

    expect(reopened.begin("victim")).toBeDefined();
    expect(reopened.state("victim")).toBe("current");
    const noop = resolvePrior!("victim", "second check", {
      verification: { engineGeneration: "unchanged", idleReads: 3 },
    });
    expect(noop).toMatchObject({ deleted: 0 });
    expect(reopened.state("victim")).toBe("current");

    const db = new Database(path, { readonly: true });
    try {
      const rows = db
        .query<
          {
            workload: string;
            reason: string;
            scope: string;
            deleted: number;
            detail: string | null;
          },
          []
        >(
          "SELECT workload, reason, scope, deleted, detail FROM inference_hold_audit ORDER BY seq ASC",
        )
        .all();
      expect(rows.map(({ detail: _detail, ...row }) => row)).toEqual([
        { workload: "victim", reason: "operator verified idle", scope: "prior", deleted: 1 },
        { workload: "victim", reason: "second check", scope: "prior", deleted: 0 },
      ]);
      const detail = JSON.parse(rows[0]?.detail ?? "null") as {
        deletedRows?: Record<string, unknown>[];
        verification?: unknown;
      };
      expect(detail.verification).toEqual({ engineGeneration: "unchanged", idleReads: 3 });
      expect(detail.deletedRows).toEqual([
        {
          hold_id: receipt?.holdId,
          incarnation: expect.any(String),
          engine_pid: 4242,
          birth_id: "darwin:1:0",
          start_time: 1_700_000_000_000,
        },
      ]);
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test("resolution deletes only explicitly settled current-incarnation rows and audits them", () => {
  const { path, open, cleanup } = fixture();
  try {
    const holds = open();
    const generation = {
      pid: 4242,
      birthId: "darwin:1:0",
      startTimeMs: 1_700_000_000_000,
    };
    const settled = holds.begin("victim", "metal", generation);
    const active = holds.begin("victim", "metal", generation);
    expect(settled?.holdId).toBeString();
    expect(active?.holdId).toBeString();
    expect(active?.holdId).not.toBe(settled?.holdId);
    const records = holds.recordedHolds?.("victim");
    expect(records).toHaveLength(2);
    expect(records?.every((row) => typeof row.createdAtMs === "number")).toBe(true);

    const resolved = holds.resolvePrior?.("victim", "operator verified idle", {
      currentIncarnationHoldIds: [settled!.holdId],
      verification: { engineGeneration: "unchanged", idleReads: 2 },
    });
    expect(resolved).toMatchObject({ deleted: 1, deletedHoldIds: [settled!.holdId] });
    expect(holds.state("victim")).toBe("current");

    const db = new Database(path, { readonly: true });
    try {
      const remaining = db
        .query<{ hold_id: string }, []>("SELECT hold_id FROM inference_holds")
        .all()
        .map((row) => row.hold_id);
      expect(remaining).toEqual([active!.holdId]);
      const audit = db
        .query<{ detail: string | null }, []>("SELECT detail FROM inference_hold_audit LIMIT 1")
        .get();
      const detail = JSON.parse(audit?.detail ?? "null") as {
        deletedRows?: Record<string, unknown>[];
        resolvingIncarnation?: unknown;
        verification?: unknown;
      };
      expect(detail.verification).toEqual({ engineGeneration: "unchanged", idleReads: 2 });
      expect(detail.deletedRows).toEqual([
        {
          hold_id: settled?.holdId,
          incarnation: expect.any(String),
          engine_pid: 4242,
          birth_id: "darwin:1:0",
          start_time: 1_700_000_000_000,
        },
      ]);
      expect(detail.resolvingIncarnation).toBe(detail.deletedRows?.[0]?.["incarnation"]);
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test("group-scoped hold clearance ignores unresolved holds in other execution groups", () => {
  const { open, cleanup } = fixture();
  try {
    const first = open();
    expect(first.begin("victim", "metal")).toBeDefined();
    expect(first.begin("unrelated", "cpu")).toBeDefined();
    const reopened = open() as InferenceHolds & {
      resolvePrior(
        workload: string,
        reason: string,
      ): { deleted: number; auditSeq: number } | undefined;
    };
    expect(reopened.allClear?.("metal")).toBe(false);
    expect(reopened.resolvePrior("victim", "operator verified idle")).toMatchObject({ deleted: 1 });
    expect(reopened.allClear?.("metal")).toBe(true);
    expect(reopened.allClear?.()).toBe(false);
    expect(reopened.state("unrelated")).toBe("prior");
  } finally {
    cleanup();
  }
});

test("resolution upgrades a pre-group legacy hold table without discarding its evidence", () => {
  const { path, open, cleanup } = fixture();
  try {
    const setup = new Database(path, { readwrite: true });
    try {
      setup.run(`
        CREATE TABLE inference_holds (
          hold_id TEXT PRIMARY KEY NOT NULL,
          workload TEXT NOT NULL,
          incarnation TEXT NOT NULL
        )
      `);
      setup.run("INSERT INTO inference_holds VALUES ('hold-1', 'victim', 'prior-incarnation')");
      setup.run("UPDATE schema_version SET version = 2");
    } finally {
      setup.close();
    }
    const holds = open();
    expect(holds.state("victim")).toBe("prior");
    expect(holds.resolvePrior?.("victim", "legacy incident resolution")).toMatchObject({
      deleted: 1,
    });
    expect(holds.state("victim")).toBe("clear");
    expect(holds.allClear?.("metal")).toBe(true);
  } finally {
    cleanup();
  }
});

test("hold columns are migrated once per journal, not on every hold access", () => {
  const { path, cleanup } = fixture();
  const query = spyOn(Database.prototype, "query");
  const tableInfoReads = (): number =>
    query.mock.calls.filter(([sql]) => sql.includes("table_info(inference_holds)")).length;
  try {
    const holds = createDurableInferenceHolds({ path, verifyJournal: () => undefined });
    expect(holds.initialize()).toBe(true);
    const afterInitialize = tableInfoReads();
    const receipt = holds.begin("victim", "metal", { pid: 4242, birthId: "darwin:1:0" });
    expect(receipt).toBeDefined();
    expect(holds.recordedGenerations?.("victim")).toEqual([{ pid: 4242, birthId: "darwin:1:0" }]);
    expect(holds.recordedHolds?.("victim")).toHaveLength(1);
    expect(receipt?.confirmCompletion()).toBe(true);
    expect(holds.resolvePrior?.("victim", "operator verified idle")).toMatchObject({ deleted: 0 });
    expect(afterInitialize).toBe(1);
    expect(tableInfoReads()).toBe(afterInitialize);
  } finally {
    query.mockRestore();
    cleanup();
  }
});

function auditRows(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    const table = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inference_hold_audit'")
      .get();
    if (table === null) return 0;
    return (
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM inference_hold_audit").get()?.n ?? 0
    );
  } finally {
    db.close();
  }
}

test("a resolution preview names the rows resolution would delete and changes nothing", () => {
  const { path, open, cleanup } = fixture();
  try {
    const first = open();
    expect(first.begin("victim", "metal")).toBeDefined();
    const reopened = open();
    const settled = reopened.begin("other", "metal");
    if (settled === undefined) throw new Error("fixture hold refused");
    const priorIds = reopened.previewPrior?.("victim", { group: "metal" });
    expect(priorIds?.holdIds).toHaveLength(1);
    expect(priorIds?.groupClearAfter).toBe(false);
    expect(
      reopened.previewPrior?.("other", {
        currentIncarnationHoldIds: [settled.holdId],
        group: "metal",
      }),
    ).toEqual({ holdIds: [settled.holdId], groupClearAfter: false });
    expect(reopened.previewPrior?.("other", { group: "metal" })).toEqual({
      holdIds: [],
      groupClearAfter: false,
    });
    expect(reopened.state("victim")).toBe("prior");
    expect(reopened.state("other")).toBe("current");
    expect(auditRows(path)).toBe(0);

    const resolution = reopened.resolvePrior?.("victim", "operator verified idle");
    expect(resolution?.deletedHoldIds).toEqual(priorIds?.holdIds ?? []);
    expect(
      reopened.previewPrior?.("other", {
        currentIncarnationHoldIds: [settled.holdId],
        group: "metal",
      }),
    ).toEqual({ holdIds: [settled.holdId], groupClearAfter: true });
    expect(reopened.state("other")).toBe("current");
    expect(auditRows(path)).toBe(1);
  } finally {
    cleanup();
  }
});

test("a resolution preview treats group-unknown legacy rows as blocking the group", () => {
  const { path, open, cleanup } = fixture();
  try {
    const first = open();
    expect(first.begin("victim", "metal")).toBeDefined();
    expect(first.begin("legacy")).toBeDefined();
    const reopened = open();
    expect(reopened.previewPrior?.("victim", { group: "metal" })?.groupClearAfter).toBe(false);
    expect(reopened.previewPrior?.("legacy")?.groupClearAfter).toBe(false);
    expect(auditRows(path)).toBe(0);
  } finally {
    cleanup();
  }
});
