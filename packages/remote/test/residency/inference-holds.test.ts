import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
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
    expect(
      first.begin("victim", "metal", {
        pid: 4242,
        birthId: "darwin:1:0",
        startTimeMs: 1_700_000_000_000,
        executable: "/opt/llama.cpp/llama-server",
        processGroupId: 4242,
        processGroupScope: "darwin",
      }),
    ).toBeDefined();
    const reopened = open() as InferenceHolds & {
      resolvePrior(
        workload: string,
        reason: string,
      ): { deleted: number; auditSeq: number } | undefined;
    };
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

    const resolved = reopened.resolvePrior("victim", "operator verified idle");
    expect(resolved).toMatchObject({ deleted: 1 });
    expect(reopened.state("victim")).toBe("clear");

    expect(reopened.begin("victim")).toBeDefined();
    expect(reopened.state("victim")).toBe("current");
    const noop = reopened.resolvePrior("victim", "second check");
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
          },
          []
        >("SELECT workload, reason, scope, deleted FROM inference_hold_audit ORDER BY seq ASC")
        .all();
      expect(rows).toEqual([
        { workload: "victim", reason: "operator verified idle", scope: "prior", deleted: 1 },
        { workload: "victim", reason: "second check", scope: "prior", deleted: 0 },
      ]);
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
