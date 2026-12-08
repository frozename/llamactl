// Part of #519
import { describe, expect, spyOn, test } from "bun:test";

import type { ApplyManifestOutcome, ApplyResult } from "../../remote/src/workload/apply.js";
import type { ModelHostManifest } from "../../remote/src/workload/modelhost-schema.js";
import type { ModelRun } from "../../remote/src/workload/schema.js";

import { parseModelHost } from "../../remote/src/workload/modelhost-store.js";
import { parseWorkload } from "../../remote/src/workload/store.js";
import { runEnable } from "../src/commands/enable.js";
import { type SetEnabledDeps, setWorkloadEnabledWithDeps } from "../src/commands/setEnabled.js";

function writtenText(calls: readonly (readonly unknown[])[]): string {
  return calls
    .map(([chunk]) => {
      if (typeof chunk === "string") return chunk;
      if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString("utf8");
      return String(chunk);
    })
    .join("");
}

const NOW = "2026-05-13T00:00:00.000Z";
const ERROR =
  "refusing to evict 'a': it has been ready for 3s, under the node's minResidencySeconds of 600; retry in 597s; no eviction, stop, or start was attempted";

const RESIDENCY_REASONS = [
  "EvictMinResidency",
  "EvictMinResidencyUnknown",
  "EvictCooldown",
  "EvictCooldownUnknown",
] as const;

function makeManifest(): ModelRun {
  return parseWorkload(
    [
      "apiVersion: llamactl/v1",
      "kind: ModelRun",
      "metadata:",
      "  name: b",
      "  annotations:",
      "    llamactl.io/evict: a",
      "spec:",
      "  node: gpu1",
      "  enabled: false",
      "  target:",
      "    kind: rel",
      "    value: fake-org/fake-model.gguf",
      "  restartPolicy: Always",
      "",
    ].join("\n"),
  );
}

function makeModelHostManifest(): ModelHostManifest {
  return parseModelHost(
    [
      "apiVersion: llamactl/v1",
      "kind: ModelHost",
      "metadata:",
      "  name: b-host",
      "spec:",
      "  enabled: false",
      "  node: local",
      "  engine: omlx",
      "  binary: /tmp/omlx",
      "  endpoint:",
      "    host: 127.0.0.1",
      "    port: 8094",
      "  hostedModels:",
      "    - rel: fake-org/fake-model.gguf",
      "  extraArgs: []",
      "  timeoutSeconds: 60",
      "",
    ].join("\n"),
  );
}

// The shape evictRefusalResult produces when the server is not matching:
// action 'pending', a Failed status with a single Applied/False condition
// carrying the refusal reason and the error message.
function shapeA(reason: string): ApplyResult {
  return {
    action: "pending",
    error: ERROR,
    statusSection: {
      phase: "Failed",
      serverPid: null,
      endpoint: null,
      lastTransitionTime: NOW,
      conditions: [
        {
          type: "Applied",
          status: "False",
          reason,
          message: ERROR,
          lastTransitionTime: NOW,
        },
      ],
    },
  };
}

// The shape evictRefusalResult produces when a running server already
// matches: action 'unchanged', Applied/True plus an EvictRefused/False
// condition carrying the refusal reason.
function shapeB(reason: string): ApplyResult {
  return {
    action: "unchanged",
    error: ERROR,
    statusSection: {
      phase: "Running",
      serverPid: 4242,
      endpoint: "http://127.0.0.1:8080",
      lastTransitionTime: NOW,
      conditions: [
        {
          type: "Applied",
          status: "True",
          reason: "unchanged",
          lastTransitionTime: NOW,
        },
        {
          type: "EvictRefused",
          status: "False",
          reason,
          message: ERROR,
          lastTransitionTime: NOW,
        },
      ],
    },
  };
}

function makeDeps(result: ApplyResult, saved: ModelRun[]): SetEnabledDeps {
  return {
    loadWorkloadByName: (): ModelRun => makeManifest(),
    saveWorkload: (manifest: ModelRun): string => {
      saved.push(manifest);
      return "";
    },
    listNodeRuns: () => [],
    loadConfig: () => ({ currentContext: "default", contexts: [], clusters: [], users: [] }),
    resolveNode: (_cfg: unknown, node: string) => ({ node: { endpoint: `https://${node}` } }),
    getNodeClientByName: (): never => {
      throw new Error("getNodeClientByName must not be called");
    },
    catalogQualificationStages: () => new Map(),
    applyOne: () => Promise.resolve(result),
  } as unknown as SetEnabledDeps;
}

describe("#519 enable residency policy refusal lines", () => {
  for (const [index, reason] of RESIDENCY_REASONS.entries()) {
    test(`R${String(index + 1)}: shape A residency refusal ${reason} prints the residency line`, async () => {
      const result = await setWorkloadEnabledWithDeps("b", true, makeDeps(shapeA(reason), []));
      expect(result.code).toBe(1);
      expect(result.message).toBe(
        `enable: ${ERROR}\nenable: residency policy refused: ${reason}\n`,
      );
    });
  }

  test("R5: shape B residency refusal EvictCooldown prints the residency line", async () => {
    const result = await setWorkloadEnabledWithDeps(
      "b",
      true,
      makeDeps(shapeB("EvictCooldown"), []),
    );
    expect(result.code).toBe(1);
    expect(result.message).toBe(
      `enable: ${ERROR}\nenable: residency policy refused: EvictCooldown\n`,
    );
  });

  test("R6: runEnable prints the error line then the residency line on stderr", async () => {
    const deps = makeDeps(shapeA("EvictMinResidency"), []);
    const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const code = await runEnable(["b"], {
        setWorkloadEnabled: (name, enabled) => setWorkloadEnabledWithDeps(name, enabled, deps),
      });
      expect(code).toBe(1);
      expect(writtenText(stdout.mock.calls)).toBe("");
      const text = writtenText(stderr.mock.calls);
      expect(text).toContain("enable: refusing to evict 'a'");
      expect(text).toContain("enable: residency policy refused: EvictMinResidency\n");
      expect(text.indexOf("enable: refusing to evict 'a'")).toBeLessThan(
        text.indexOf("enable: residency policy refused: EvictMinResidency"),
      );
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  test("G1: EvictVictimBusy prints only the error line, no residency line", async () => {
    const result = await setWorkloadEnabledWithDeps(
      "b",
      true,
      makeDeps(shapeA("EvictVictimBusy"), []),
    );
    expect(result.code).toBe(1);
    expect(result.message).toBe(`enable: ${ERROR}\n`);
    expect(result.message).not.toContain("residency policy refused");
  });

  test("G2: an admission refusal keeps the admission line and reason", async () => {
    const result = await setWorkloadEnabledWithDeps(
      "b",
      true,
      makeDeps(shapeA("BudgetExceeded"), []),
    );
    expect(result.code).toBe(1);
    expect(result.message).toBe(`enable: ${ERROR}\nenable: admission refused: BudgetExceeded\n`);
    expect(result.reason).toBe("BudgetExceeded");
  });

  test("G3: the residency refusal does not widen SetEnabledResult.reason", async () => {
    const result = await setWorkloadEnabledWithDeps(
      "b",
      true,
      makeDeps(shapeA("EvictMinResidency"), []),
    );
    expect(result.reason).toBeUndefined();
  });

  test("G4: a refused enable never saves spec.enabled true", async () => {
    const saved: ModelRun[] = [];
    await setWorkloadEnabledWithDeps("b", true, makeDeps(shapeA("EvictMinResidency"), saved));
    for (const manifest of saved) {
      expect(manifest.spec.enabled).toBe(false);
    }
  });

  test("G5: a ModelHost evict refusal prints only the error line", async () => {
    const deps = {
      loadWorkloadByName: (): ModelRun => {
        throw new Error("not a ModelRun");
      },
      loadModelHostByName: (): ModelHostManifest => makeModelHostManifest(),
      saveModelHost: (_manifest: ModelHostManifest): string => "",
      listNodeRuns: () => [],
      getNodeClientByName: (): never => {
        throw new Error("getNodeClientByName must not be called");
      },
      applyOneModelHost: (): Promise<ApplyManifestOutcome> =>
        Promise.resolve({ ok: false, error: ERROR } as ApplyManifestOutcome),
    } as unknown as SetEnabledDeps;
    const result = await setWorkloadEnabledWithDeps("b-host", true, deps);
    expect(result.code).toBe(1);
    expect(result.message).toBe(`enable: ${ERROR}\n`);
  });
});
