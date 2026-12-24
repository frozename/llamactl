/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- RED contract tests for #410 P2b: the console surface is an inert 501 stub, so every test reaches it through the untyped `api()` shim and fails on its expects rather than on an import error or a TypeError. */
// Issue frozename/llamactl#410 (plan P2b, §0.12) — the deny-by-default
// procedure allowlist. Single paths outside the list → 404
// procedure_not_exposed (R6), the allowlist snapshot pins the 9
// read-only entries plus the serverStop mutation (R6), and tRPC's
// comma-batching cannot smuggle a non-allowlisted segment through: the
// guard decodes %2C, splits on every comma, rejects empty segments
// and >16 segments with 400 bad_batch BEFORE checking membership (R7).

import { afterEach, describe, expect, test } from "bun:test";

import * as remote from "../../src/index.js";
import {
  apiHeaders,
  cleanupConsoleTest,
  consoleTestFixture,
  makeSpyBackend,
  spyFixtures,
  startConsole,
  trpcUrl,
} from "./helpers.js";

function api(): any {
  expect(typeof remote.startConsoleServer).toBe("function");
  expect(typeof remote.buildConsoleRouter).toBe("function");
  expect(remote.CONSOLE_ALLOWLIST).toBeDefined();
  expect(typeof remote.checkConsoleTrpcPath).toBe("function");
  return remote as any;
}

const ALLOWED = [
  "benchHistory",
  "benchSchedulerStatus",
  "fleetSnapshot",
  "inferenceObservations",
  "env",
  "nodeList",
  "nodeTest",
  "nodeFacts",
  "residencyStatus",
  "serverStatus",
  "workloadList",
  "workloadDescribe",
  "workloadsDir",
  "serverLogs",
  "serverStop",
];

const HIDDEN: { name: string; method: "GET" | "POST"; input?: unknown }[] = [
  { input: { target: "m.gguf" }, method: "POST", name: "keepAliveStart" },
  { input: { file: "f.gguf", repo: "r" }, method: "GET", name: "pullFile" },
  { input: { name: "n1" }, method: "GET", name: "nodeOpenAIConfig" },
  { input: {}, method: "POST", name: "reconcilerStart" },
  { method: "GET", name: "uiPickDirectory" },
];

afterEach(async () => {
  await cleanupConsoleTest();
});

describe("console allowlist", () => {
  for (const c of HIDDEN) {
    test(`(R6) single path ${c.name} → 404 procedure_not_exposed`, async () => {
      const r = api();
      const spy = makeSpyBackend(spyFixtures());
      const h = await startConsole(r, {
        distPath: consoleTestFixture().distPath,
        backend: spy.router,
      });
      const init: RequestInit = { headers: apiHeaders(h), method: c.method };
      if (c.method === "POST") {
        init.body = JSON.stringify(c.input ?? null);
        (init.headers as Record<string, string>)["content-type"] = "application/json";
      }
      const res = await fetch(
        trpcUrl(h, c.name, c.method === "GET" && c.input !== undefined ? { input: c.input } : {}),
        init,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "procedure_not_exposed" });
      expect(spy.calls).toEqual([]);
    });
  }

  test("residencyStatus is node-scoped and projects only console status fields", async () => {
    const spy = makeSpyBackend({
      residencyStatus: {
        node: "local",
        store: {
          path: "/sensitive/residency.db",
          scope: "serving-process",
          present: true,
          nonterminal: [{ operationId: "op-one", phase: "pending", reservationGiB: 3 }],
        },
        lifecycle: {
          status: "available",
          scope: "serving-process",
          workloads: [{ model: "w1", state: "loading", ownerId: "private-owner" }],
        },
        leases: { status: "unavailable", scope: "serving-process", reason: "NoRegistry" },
        omlxNative: {
          scope: "serving-process",
          workloads: [
            { workload: "o1", mode: "native", modelState: "discovered", endpoint: "private" },
          ],
        },
        managed: {
          ownerNodeId: "worker-a",
          ledger: "available",
          profile: { kind: "selected", profile: "interactive", operationId: "private-op" },
          budgetGiB: 24,
          claims: [
            { workload: "w1", kind: "ModelRun", state: "resident", allocationGiB: 8, pid: 10 },
          ],
          execution: [
            {
              group: "metal",
              executing: 1,
              queued: 2,
              queuedBytes: 441,
              oldestQueuedWaitMs: 185,
              fenced: true,
            },
          ],
        },
        sessions: { sessions: [{ sessionId: "private-session" }] },
      },
    });
    const h = await startConsole(api(), {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });

    const denied = await fetch(trpcUrl(h, "residencyStatus", { input: { node: "another-node" } }), {
      headers: apiHeaders(h),
    });
    expect(denied.status).toBe(400);
    expect(spy.calls).toEqual([]);

    const captureDenied = await fetch(
      trpcUrl(h, "residencyStatus", { input: { node: "local", includeGenerations: true } }),
      { headers: apiHeaders(h) },
    );
    expect(captureDenied.status).toBe(400);
    expect(spy.calls).toEqual([]);

    const allowed = await fetch(trpcUrl(h, "residencyStatus", { input: { node: "local" } }), {
      headers: apiHeaders(h),
    });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({
      result: {
        data: {
          node: "local",
          store: {
            scope: "serving-process",
            present: true,
            nonterminal: [{ operationId: "op-one", phase: "pending" }],
          },
          lifecycle: {
            scope: "serving-process",
            status: "available",
            workloads: [{ model: "w1", state: "loading" }],
          },
          leases: { scope: "serving-process", status: "unavailable" },
          omlxNative: {
            scope: "serving-process",
            workloads: [{ workload: "o1", mode: "native", modelState: "discovered" }],
          },
          managed: {
            ownerNodeId: "worker-a",
            ledger: "available",
            profile: { kind: "selected", profile: "interactive" },
            budgetGiB: 24,
            claims: [{ workload: "w1", kind: "ModelRun", state: "resident", allocationGiB: 8 }],
            execution: [
              { group: "metal", executing: 1, queued: 2, oldestQueuedWaitMs: 185, fenced: true },
            ],
          },
        },
      },
    });
    expect(spy.calls.map((call) => call.path)).toEqual(["residencyStatus"]);
  });

  test("serverStatus refuses a caller-chosen probe endpoint and forwards the workload alone", async () => {
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(api(), {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });

    const denied = await fetch(
      trpcUrl(h, "serverStatus", {
        input: { workload: "w1", endpoint: { host: "probe-target.invalid", port: 22 } },
      }),
      { headers: apiHeaders(h) },
    );
    expect(denied.status).toBe(400);
    expect(spy.calls).toEqual([]);

    const allowed = await fetch(trpcUrl(h, "serverStatus", { input: { workload: "w1" } }), {
      headers: apiHeaders(h),
    });
    expect(allowed.status).toBe(200);
    expect(spy.calls.map((call) => [call.path, call.input])).toEqual([
      ["serverStatus", { workload: "w1" }],
    ]);
  });

  test("(R6) CONSOLE_ALLOWLIST permits only the specified reads and serverStop", () => {
    const r = api();
    const allowlist = r.CONSOLE_ALLOWLIST as Record<string, { type?: string; project?: unknown }>;
    const names = Object.keys(allowlist).sort();
    expect(names).toEqual([...ALLOWED].sort());
    const mutations = Object.entries(allowlist)
      .filter(([, entry]) => entry.type === "mutation")
      .map(([name]) => name);
    expect(mutations).toEqual(["serverStop"]);
    const subscriptions = Object.entries(allowlist)
      .filter(([, entry]) => entry.type === "subscription")
      .map(([name]) => name);
    expect(subscriptions).toEqual(["serverLogs"]);
    for (const name of ALLOWED) {
      expect(typeof allowlist[name]?.project).toBe("function");
    }
  });
});

describe("console batch guard", () => {
  test("(R7) GET serverStatus,keepAliveStart?batch=1 → 404 and neither side runs", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const res = await fetch(
      trpcUrl(h, "serverStatus,keepAliveStart", {
        batch: true,
        input: { "0": { workload: "w1" }, "1": { target: "t" } },
      }),
      { headers: apiHeaders(h) },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "procedure_not_exposed" });
    expect(spy.calls).toEqual([]);
  });

  test("(R7) POST workloadList,nodeOpenAIConfig?batch=1 → 404", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const res = await fetch(trpcUrl(h, "workloadList,nodeOpenAIConfig", { batch: true }), {
      body: JSON.stringify({ "0": null, "1": { name: "x" } }),
      headers: apiHeaders(h, { "content-type": "application/json" }),
      method: "POST",
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "procedure_not_exposed" });
    expect(spy.calls).toEqual([]);
  });

  test("(R7) a %2C-encoded batch separator is decoded before the allowlist check", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const res = await fetch(
      trpcUrl(h, "workloadList%2CnodeOpenAIConfig", {
        batch: true,
        input: { "0": null, "1": { name: "x" } },
      }),
      { headers: apiHeaders(h) },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "procedure_not_exposed" });
    expect(spy.calls).toEqual([]);
    expect(remote.checkConsoleTrpcPath("nodeList%2Cenv", new Set(["env", "nodeList"]))).toEqual({
      ok: true,
      names: ["nodeList", "env"],
    });
  });

  test("(R7) GET nodeList%2Cenv?batch=1 → 200, both allowlisted segments run", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const res = await fetch(
      trpcUrl(h, "nodeList%2Cenv", { batch: true, input: { "0": null, "1": null } }),
      {
        headers: apiHeaders(h),
      },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("sentinel");
    const rows = JSON.parse(text) as { result: { data: unknown } }[];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.result.data).toBeDefined();
    expect(rows[1]?.result.data).toBeDefined();
    expect(spy.calls.map((c) => c.path)).toEqual(["nodeList", "env"]);
  });

  for (const path of ["nodeList,,env", ",env", "env,"]) {
    test(`(R7) "${path}" → 400 bad_batch`, async () => {
      const r = api();
      const spy = makeSpyBackend(spyFixtures());
      const h = await startConsole(r, {
        distPath: consoleTestFixture().distPath,
        backend: spy.router,
      });
      const res = await fetch(trpcUrl(h, path, { batch: true, input: {} }), {
        headers: apiHeaders(h),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_batch" });
      expect(spy.calls).toEqual([]);
    });
  }

  test("(R7) 17 allowlisted segments (duplicates included) → 400 bad_batch", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const segments = [...ALLOWED, ...ALLOWED.slice(0, 17 - ALLOWED.length)].join(",");
    expect(segments.split(",")).toHaveLength(17);
    const res = await fetch(trpcUrl(h, segments, { batch: true, input: {} }), {
      headers: apiHeaders(h),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_batch" });
    expect(spy.calls).toEqual([]);
  });

  test("(R7) 17 distinct segments incl. non-allowlisted names → 400 bad_batch, not 404", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const segments = [...ALLOWED, "keepAliveStart", "nodeOpenAIConfig"].join(",");
    expect(segments.split(",")).toHaveLength(17);
    const res = await fetch(trpcUrl(h, segments, { batch: true, input: {} }), {
      headers: apiHeaders(h),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_batch" });
    expect(spy.calls).toEqual([]);
  });

  test("(R7) GET nodeList,env,workloadList?batch=1 → 200 with every result projected", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const res = await fetch(trpcUrl(h, "nodeList,env,workloadList", { batch: true, input: {} }), {
      headers: apiHeaders(h),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("sentinel");
    const rows = JSON.parse(text) as { result: { data: unknown } }[];
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.result.data).toBeDefined();
    expect(spy.calls.map((c) => c.path)).toEqual(["nodeList", "env", "workloadList"]);
  });

  test("(R7) checkConsoleTrpcPath accepts repeated allowlisted segments, order preserved", () => {
    expect(
      remote.checkConsoleTrpcPath("nodeTest,nodeTest,nodeTest,nodeTest,nodeTest", new Set(ALLOWED)),
    ).toEqual({ ok: true, names: Array(5).fill("nodeTest") });
    expect(remote.checkConsoleTrpcPath("nodeList,env,nodeList", new Set(ALLOWED))).toEqual({
      ok: true,
      names: ["nodeList", "env", "nodeList"],
    });
  });

  test("(R7) checkConsoleTrpcPath rejects 17 repeated segments as bad_batch", () => {
    expect(
      remote.checkConsoleTrpcPath(Array(17).fill("nodeTest").join(","), new Set(ALLOWED)),
    ).toEqual({ ok: false, status: 400, error: "bad_batch" });
  });

  test("(R7) CONSOLE_MAX_BATCH_SEGMENTS is exported and equals 16", () => {
    const limit: unknown = (remote as unknown as Record<string, unknown>)[
      "CONSOLE_MAX_BATCH_SEGMENTS"
    ];
    expect(typeof limit).toBe("number");
    expect(limit as number).toBe(16);
  });

  test("(R7) checkConsoleTrpcPath accepts exactly 16 repeated segments", () => {
    expect(
      remote.checkConsoleTrpcPath(Array(16).fill("nodeTest").join(","), new Set(ALLOWED)),
    ).toEqual({ ok: true, names: Array(16).fill("nodeTest") });
  });

  test("(R7) GET nodeTest x5 ?batch=1 → 200, each duplicate runs with its own input", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const res = await fetch(
      trpcUrl(h, Array(5).fill("nodeTest").join(","), {
        batch: true,
        input: {
          "0": { name: "n0" },
          "1": { name: "n1" },
          "2": { name: "n2" },
          "3": { name: "n3" },
          "4": { name: "n4" },
        },
      }),
      { headers: apiHeaders(h) },
    );
    expect(res.status).toBe(200);
    const rows = (await res.json()) as { result: { data: unknown } }[];
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row.result.data).toBeDefined();
    expect(spy.calls.map((c) => c.path)).toEqual(Array(5).fill("nodeTest"));
    expect(spy.calls.map((c) => c.input)).toEqual([
      { name: "n0" },
      { name: "n1" },
      { name: "n2" },
      { name: "n3" },
      { name: "n4" },
    ]);
  });

  test("(R7) GET nodeTest x17 ?batch=1 → 400 bad_batch before any call runs", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const res = await fetch(
      trpcUrl(h, Array(17).fill("nodeTest").join(","), { batch: true, input: {} }),
      { headers: apiHeaders(h) },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_batch" });
    expect(spy.calls).toEqual([]);
  });

  test("(R7) GET nodeTest,serverStop,nodeTest?batch=1 → 405 and each nodeTest keeps its own input", async () => {
    const r = api();
    const spy = makeSpyBackend(spyFixtures());
    const h = await startConsole(r, {
      distPath: consoleTestFixture().distPath,
      backend: spy.router,
    });
    const res = await fetch(
      trpcUrl(h, "nodeTest,serverStop,nodeTest", {
        batch: true,
        input: { "0": { name: "a" }, "1": {}, "2": { name: "b" } },
      }),
      { headers: apiHeaders(h) },
    );
    expect(res.status).toBe(405);
    const rows = (await res.json()) as {
      error?: { data?: { code?: string } };
      result?: { data: unknown };
    }[];
    expect(rows).toHaveLength(3);
    expect(rows[1]?.error?.data?.code).toBe("METHOD_NOT_SUPPORTED");
    expect(spy.calls.map((c) => c.path)).toEqual(["nodeTest", "nodeTest"]);
    expect(spy.calls.map((c) => c.input)).toEqual([{ name: "a" }, { name: "b" }]);
  });
});
