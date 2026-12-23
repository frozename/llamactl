import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, expect, test } from "bun:test";

import type * as ResidencyModule from "../src/commands/residency.js";

import { EMPTY_GLOBALS, resetGlobals, setGlobals } from "../src/dispatcher.js";

beforeEach(() => {
  setGlobals({ ...EMPTY_GLOBALS });
});

afterEach(() => {
  resetGlobals();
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

function recordingClient(
  calls: string[],
  inputs: unknown[],
  payload: unknown,
): {
  client: NodeClient;
  nodes: string[];
  deps: { getNodeClientByName(node: string): NodeClient };
} {
  const nodes: string[] = [];
  const client = new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "residencyResolveInferenceHoldPreview") {
          return {
            query: (input: unknown): Promise<unknown> => {
              calls.push("residencyResolveInferenceHoldPreview.query");
              inputs.push(input);
              return Promise.resolve(payload);
            },
          };
        }
        if (prop !== "residencyResolveInferenceHold") return undefined;
        return {
          mutate: (input: unknown): Promise<unknown> => {
            calls.push("residencyResolveInferenceHold.mutate");
            inputs.push(input);
            return Promise.resolve(payload);
          },
        };
      },
    },
  ) as unknown as NodeClient;
  return {
    client,
    nodes,
    deps: {
      getNodeClientByName(node: string): NodeClient {
        nodes.push(node);
        return client;
      },
    },
  };
}

test("residency resolve-inference-hold routes the confirmed mutation to the requested node", async () => {
  const residency = await loadResidency();
  const payload = {
    ok: true,
    workload: "gufo",
    group: "metal",
    holdsDeleted: 1,
    fenceCleared: true,
    auditSeq: 7,
  };
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const rec = recordingClient(calls, inputs, payload);

  const { result, stdout, stderr } = await withCapturedIo(() =>
    residency.runResidency(
      ["resolve-inference-hold", "gufo", "--reason", "verified idle", "--yes", "--node", "z13"],
      rec.deps,
    ),
  );

  expect(result).toBe(0);
  expect(stderr).toBe("");
  expect(rec.nodes).toEqual(["z13"]);
  expect(calls).toEqual(["residencyResolveInferenceHold.mutate"]);
  expect(inputs).toEqual([{ workload: "gufo", reason: "verified idle", confirm: true }]);
  expect(stdout).toContain("Resolved inference hold: gufo");
  expect(stdout).toContain("inference holds deleted 1");
  expect(stdout).not.toContain("prior holds");
  expect(stdout).toContain("unfenced metal");
});

test("residency resolve-inference-hold prints a verification refusal and exits nonzero", async () => {
  const residency = await loadResidency();
  const payload = {
    ok: false,
    reason: "EngineSlotBusy",
    detail: "slot 0 is still processing",
  };
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const rec = recordingClient(calls, inputs, payload);

  const { result, stdout, stderr } = await withCapturedIo(() =>
    residency.runResidency(
      ["resolve-inference-hold", "gufo", "--reason", "verified idle", "--yes", "--node", "z13"],
      rec.deps,
    ),
  );

  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("EngineSlotBusy: slot 0 is still processing");
});

test("residency resolve-inference-hold reports an uncleared fence and exits nonzero", async () => {
  const residency = await loadResidency();
  const payload = {
    ok: false,
    outcome: "not_cleared",
    workload: "gufo",
    group: "metal",
    holdsDeleted: 1,
    fenceCleared: false,
    error: "the execution group fence remains active",
  };
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const rec = recordingClient(calls, inputs, payload);

  const { result, stdout, stderr } = await withCapturedIo(() =>
    residency.runResidency(
      ["resolve-inference-hold", "gufo", "--reason", "verified idle", "--yes", "--node", "z13"],
      rec.deps,
    ),
  );

  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("not_cleared");
  expect(stderr).toContain("the execution group fence remains active");
});

test("residency resolve-inference-hold refuses locally without --yes", async () => {
  const residency = await loadResidency();
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const rec = recordingClient(calls, inputs, { ok: true });

  const { result, stdout, stderr } = await withCapturedIo(() =>
    residency.runResidency(
      ["resolve-inference-hold", "gufo", "--reason", "verified idle", "--node", "z13"],
      rec.deps,
    ),
  );

  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("refusing without --yes");
  expect(calls).toEqual([]);
  expect(rec.nodes).toEqual([]);
});

test("residency resolve-inference-hold --dry-run sends only the preview query", async () => {
  const residency = await loadResidency();
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const rec = recordingClient(calls, inputs, {
    ok: true,
    outcome: "would_resolve",
    workload: "gufo",
    group: "metal",
    wouldDeleteHoldIds: ["hold-1"],
    wouldClearFence: true,
  });

  const { result, stdout, stderr } = await withCapturedIo(() =>
    residency.runResidency(
      ["resolve-inference-hold", "gufo", "--reason", "verified idle", "--dry-run", "--node", "z13"],
      rec.deps,
    ),
  );

  expect(result).toBe(0);
  expect(stderr).toBe("");
  expect(rec.nodes).toEqual(["z13"]);
  expect(calls).toEqual(["residencyResolveInferenceHoldPreview.query"]);
  expect(inputs).toEqual([{ workload: "gufo", reason: "verified idle" }]);
  expect(stdout).toContain("Would delete: hold-1");
});

test("residency resolve-inference-hold requires one node target", async () => {
  const residency = await loadResidency();
  for (const nodeArgs of [[], ["--node", "all"]]) {
    const calls: string[] = [];
    const inputs: unknown[] = [];
    const rec = recordingClient(calls, inputs, { ok: true });
    const { result, stdout, stderr } = await withCapturedIo(() =>
      residency.runResidency(
        ["resolve-inference-hold", "gufo", "--reason", "verified idle", "--yes", ...nodeArgs],
        rec.deps,
      ),
    );
    expect(result).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/node/);
    expect(calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  }
});
