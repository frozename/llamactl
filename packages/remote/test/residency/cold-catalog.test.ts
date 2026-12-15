/**
 * #280 DF-07 — declared cold catalog. `src/residency/catalog` lands with
 * the fix, so its exports are reached through a guarded dynamic import:
 * at base the module is absent, `.catch` yields {}, and each case fails
 * by assertion — never by a missing module or a type error. The specifier
 * stays a `string` (not a literal) so `tsc` cannot resolve it at base.
 * The core seam uses the same structural cast as the core tests.
 */
import { openaiProxy, routingCatalog } from "@llamactl/core";
import { resolveEnv } from "@llamactl/core/env";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";

import type { buildDeclaredModelEntries, listDeclaredModels } from "../../src/residency/catalog.js";
import type { ModelHostManifest } from "../../src/workload/modelhost-schema.js";
import type { ModelRun } from "../../src/workload/schema.js";

import { createProxy } from "../../src/proxy/create-proxy.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { ModelHostManifestSchema } from "../../src/workload/modelhost-schema.js";
import { ModelRunSchema } from "../../src/workload/schema.js";

// Widened to `string` on purpose: a literal specifier would let `tsc`
// resolve (and fail on) the not-yet-existing module at base.
const RESIDENCY_CATALOG_SPEC = "../../src/residency/catalog.js" as string;

interface ResidencyCatalogModule {
  buildDeclaredModelEntries?: (input: unknown) => Record<string, unknown>[];
  listDeclaredModels?: (input: unknown) => Record<string, unknown>[];
}

async function residencyCatalog(): Promise<ResidencyCatalogModule> {
  const loaded = (await import(RESIDENCY_CATALOG_SPEC).catch(() => ({}))) as unknown;
  return loaded as ResidencyCatalogModule;
}

type DeclaredModelSource = (() => readonly unknown[]) | null;

// #280 DF-07 withdraw: inputs that carry withdrawnWorkloads are typed as the
// real parameter intersected with the not-yet-existing field, so they
// typecheck at base and keep typechecking once the fix lands.
type BuildDeclaredModelEntriesInput = Parameters<typeof buildDeclaredModelEntries>[0] & {
  withdrawnWorkloads?: ReadonlySet<string>;
};

type ListDeclaredModelsInput = Parameters<typeof listDeclaredModels>[0] & {
  withdrawnWorkloads?: ReadonlySet<string>;
};

const declaredSeam = openaiProxy as unknown as {
  setDeclaredModelSource?: (source: DeclaredModelSource) => void;
};

const declaredEntrySchema = routingCatalog as unknown as {
  DeclaredModelEntryV1Schema?: { safeParse(v: unknown): { success: boolean } };
};

type LeasePhase = "open" | "draining" | "unloaded";

function leasePhaseOf(
  phases: Record<string, LeasePhase>,
): (workload: string) => LeasePhase | undefined {
  return (workload) => phases[workload];
}

function declaredModelEntry(
  id: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    workload: "wl-declared",
    kind: "ModelRun",
    ownerNodeId: "local",
    state: "cold",
    autoLoadEligible: true,
    ...over,
  };
}

function hostManifest(name: string, spec: Record<string, unknown> = {}): ModelHostManifest {
  return ModelHostManifestSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: { name },
    spec: {
      engine: "omlx",
      node: "local",
      binary: "/x/engine",
      endpoint: { host: "127.0.0.1", port: 8100 },
      hostedModels: [{ rel: "org/repo/m.gguf" }],
      ...spec,
    },
  });
}

function runManifest(name: string, spec: Record<string, unknown> = {}): ModelRun {
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: { name },
    spec: {
      node: "local",
      target: { kind: "rel", value: "org/repo/run.gguf" },
      ...spec,
    },
  });
}

const NODE_RUN_YAML = `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: node-c
spec:
  node: local
  infra: []
`;

const ENV_KEYS = [
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
] as const;

let envBackup: Record<string, string | undefined> = {};

beforeAll(() => {
  envBackup = {};
  for (const key of ENV_KEYS) envBackup[key] = process.env[key];
});

afterEach(() => {
  declaredSeam.setDeclaredModelSource?.(null);
  openaiProxy.__resetOpenAIProxyRouteMapCacheForTests();
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const prev = envBackup[key];
    if (prev === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = prev;
  }
});

describe("buildDeclaredModelEntries", () => {
  test("an enabled ModelHost declares its rel and basename as cold entries", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [],
      liveModelIds: new Set<string>(),
    });

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
    ]);
  });

  test("a llamacpp ModelHost declares its rel, basename and served ids in both flag forms", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [
        hostManifest("host-a", {
          engine: "llamacpp",
          extraArgs: [
            "--alias",
            "fast-a",
            "--alias=fast-inline",
            "-a",
            "short-a",
            "--served-model-name",
            "gufo-a",
            "--served-model-name=gufo-b",
          ],
        }),
      ],
      modelRuns: [],
      liveModelIds: new Set<string>(),
    });

    expect(entries.map((entry) => entry["id"])).toEqual([
      "fast-a",
      "fast-inline",
      "gufo-a",
      "gufo-b",
      "m.gguf",
      "org/repo/m.gguf",
      "short-a",
    ]);
    for (const entry of entries) {
      expect(entry).toMatchObject({
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      });
    }
  });

  test("a ModelRun keeps its existing rel and --alias declaration behavior", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [
        runManifest("run-a", {
          target: { kind: "rel", value: "org/repo/run.gguf" },
          extraArgs: ["--alias", "run-alias", "--served-model-name", "not-a-modelrun-id"],
        }),
      ],
      liveModelIds: new Set<string>(),
    });

    expect(entries.map((entry) => entry["id"])).toEqual(["org/repo/run.gguf", "run-alias"]);
  });

  test("a ModelHost served-id collision is flagged like any duplicate declared id", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [
        hostManifest("host-a", {
          engine: "llamacpp",
          extraArgs: ["--served-model-name=shared-id"],
        }),
        hostManifest("host-b", { hostedModels: [{ rel: "shared-id" }] }),
      ],
      modelRuns: [],
      liveModelIds: new Set<string>(),
    });

    const collided = entries.filter((entry) => entry["id"] === "shared-id");
    expect(collided).toHaveLength(2);
    for (const entry of collided) {
      expect(entry).toMatchObject({
        state: "unavailable",
        autoLoadEligible: false,
        reason: "alias-collision",
      });
    }
    expect(new Set(collided.map((entry) => entry["workload"]))).toEqual(
      new Set(["host-a", "host-b"]),
    );
  });

  test("a disabled ModelHost and ModelRun declare disabled entries", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-off", { enabled: false })],
      modelRuns: [runManifest("run-off", { enabled: false })],
      liveModelIds: new Set<string>(),
    });

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-off",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "disabled",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-off",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "disabled",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/run.gguf",
        workload: "run-off",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "disabled",
        autoLoadEligible: false,
      },
    ]);
  });

  test("an id in liveModelIds is ready and not auto-load eligible", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [],
      liveModelIds: new Set(["m.gguf"]),
    });

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "ready",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
    ]);
  });

  test("a ModelRun declares its rel target and --alias entries", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [
        runManifest("run-a", {
          target: { kind: "rel", value: "org/repo/run.gguf" },
          extraArgs: ["--alias", "fast-a"],
        }),
      ],
      liveModelIds: new Set<string>(),
    });

    expect(entries).toMatchObject([
      {
        id: "fast-a",
        workload: "run-a",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
      {
        id: "org/repo/run.gguf",
        workload: "run-a",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
    ]);
  });

  test("ModelRuns that cannot declare local ids yield nothing", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [
        runManifest("run-alias", { target: { kind: "alias", value: "best" } }),
        runManifest("run-gw", { gateway: true }),
        runManifest("run-auto", { node: "auto" }),
        runManifest("run-remote", { node: "gpu1" }),
      ],
      liveModelIds: new Set<string>(),
    });

    expect(entries).toEqual([]);
  });

  test("colliding declarations yield unavailable alias-collision entries", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [runManifest("run-b", { target: { kind: "rel", value: "org/repo/m.gguf" } })],
      liveModelIds: new Set<string>(),
    });

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "unavailable",
        autoLoadEligible: false,
        reason: "alias-collision",
      },
      {
        id: "org/repo/m.gguf",
        workload: "run-b",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "unavailable",
        autoLoadEligible: false,
        reason: "alias-collision",
      },
    ]);
  });

  test("absolute-path ids are dropped", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-ok", { hostedModels: [{ rel: "org/repo/ok.gguf" }] })],
      modelRuns: [
        runManifest("run-abs", { target: { kind: "rel", value: "/abs/secret/model.gguf" } }),
      ],
      liveModelIds: new Set<string>(),
    });

    expect(entries.map((e) => e["id"])).toEqual(["ok.gguf", "org/repo/ok.gguf"]);
    expect(entries.some((e) => String(e["id"]).startsWith("/"))).toBe(false);
  });

  test("ModelHost with an absolute hostedModels[0].rel drops it, keeps relative", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const absHost: ModelHostManifest = {
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name: "host-abs" },
      spec: {
        engine: "omlx",
        node: "local",
        enabled: true,
        binary: "/x/engine",
        endpoint: { host: "127.0.0.1", port: 8100 },
        hostedModels: [{ rel: "/abs/secret/model.gguf" }, { rel: "org/relative/model.gguf" }],
        extraArgs: [],
        restartPolicy: "Always",
        timeoutSeconds: 60,
      },
    };

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [absHost],
      modelRuns: [],
      liveModelIds: new Set<string>(),
    });

    const declaredModelIds = entries.map((e) => e["id"]);
    expect(declaredModelIds).toEqual(["model.gguf"]);
    expect(declaredModelIds.some((id) => String(id).startsWith("/"))).toBe(false);
  });

  test("entries carry no host, port, binary, env or path keys", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [
        runManifest("run-b", {
          target: { kind: "rel", value: "org/repo/m.gguf" },
          extraArgs: ["--alias", "fast-a"],
        }),
      ],
      liveModelIds: new Set<string>(),
    });

    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      for (const key of ["host", "port", "binary", "env", "path"]) {
        expect(key in entry).toBe(false);
      }
    }
  });

  test("every entry passes DeclaredModelEntryV1Schema", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [
        runManifest("run-b", {
          target: { kind: "rel", value: "org/repo/m.gguf" },
          extraArgs: ["--alias", "fast-a"],
        }),
      ],
      liveModelIds: new Set<string>(),
    });

    const schema = declaredEntrySchema.DeclaredModelEntryV1Schema;
    expect(schema).toBeDefined();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(schema!.safeParse(entry).success).toBe(true);
    }
  });

  test("a ModelHost pinned to another node yields no claims", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-gpu1", { node: "gpu1" })],
      modelRuns: [],
      liveModelIds: new Set<string>(),
    });

    expect(entries).toEqual([]);
  });

  test("output is sorted by id then workload", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [
        hostManifest("zeta-host", { hostedModels: [{ rel: "org/z.gguf" }] }),
        hostManifest("alpha-host", { hostedModels: [{ rel: "org/a.gguf" }] }),
      ],
      modelRuns: [runManifest("beta-run")],
      liveModelIds: new Set<string>(),
    });

    expect(entries.map((e) => e["id"])).toEqual([
      "a.gguf",
      "org/a.gguf",
      "org/repo/run.gguf",
      "org/z.gguf",
      "z.gguf",
    ]);
  });

  test("a draining workload with no live route is draining and not auto-load eligible", async () => {
    // Kills: dropping the draining branch in stateForClaim.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [runManifest("run-a", { target: { kind: "rel", value: "org/repo/a.gguf" } })],
      liveModelIds: new Set<string>(),
      workloadPhase: leasePhaseOf({ "run-a": "draining" }),
    });

    expect(entries).toMatchObject([
      {
        id: "org/repo/a.gguf",
        workload: "run-a",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "draining",
        autoLoadEligible: false,
      },
    ]);
  });

  test("a draining workload with a live route is draining, not ready", async () => {
    // Kills: checking liveModelIds before the lease phase.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [runManifest("run-a", { target: { kind: "rel", value: "org/repo/a.gguf" } })],
      liveModelIds: new Set(["org/repo/a.gguf"]),
      workloadPhase: leasePhaseOf({ "run-a": "draining" }),
    });

    expect(entries).toMatchObject([
      {
        id: "org/repo/a.gguf",
        workload: "run-a",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "draining",
        autoLoadEligible: false,
      },
    ]);
  });

  test("a live id whose workload is still unloaded is loading", async () => {
    // Kills: mapping live+unloaded to ready.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [runManifest("run-a", { target: { kind: "rel", value: "org/repo/a.gguf" } })],
      liveModelIds: new Set(["org/repo/a.gguf"]),
      workloadPhase: leasePhaseOf({ "run-a": "unloaded" }),
    });

    expect(entries).toMatchObject([
      {
        id: "org/repo/a.gguf",
        workload: "run-a",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "loading",
        autoLoadEligible: false,
      },
    ]);
  });

  test("an unloaded workload with no live route stays cold and auto-load eligible", async () => {
    // Guard: passes at base — unloaded alone must not block auto-load.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [runManifest("run-a", { target: { kind: "rel", value: "org/repo/a.gguf" } })],
      liveModelIds: new Set<string>(),
      workloadPhase: leasePhaseOf({ "run-a": "unloaded" }),
    });

    expect(entries).toMatchObject([
      {
        id: "org/repo/a.gguf",
        workload: "run-a",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
    ]);
  });

  test("an open phase or an absent workloadPhase keeps ready/cold", async () => {
    // Guard: passes at base — open and absent phases preserve live→ready,
    // else→cold exactly as the pre-phase projection did.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const input = {
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [],
      liveModelIds: new Set(["m.gguf"]),
    };
    const expected = [
      { id: "m.gguf", state: "ready", autoLoadEligible: false },
      { id: "org/repo/m.gguf", state: "cold", autoLoadEligible: true },
    ];

    expect(mod.buildDeclaredModelEntries!({ ...input, workloadPhase: () => "open" })).toMatchObject(
      expected,
    );
    expect(mod.buildDeclaredModelEntries!(input)).toMatchObject(expected);
  });

  test("collision and disabled take precedence over the lease phase", async () => {
    // Guard: passes at base — kills a fix that orders the phase check
    // ahead of the collided/disabled checks in stateForClaim.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const collided = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [runManifest("run-b", { target: { kind: "rel", value: "org/repo/m.gguf" } })],
      liveModelIds: new Set<string>(),
      workloadPhase: leasePhaseOf({ "host-a": "draining", "run-b": "draining" }),
    });
    const collidedEntries = collided.filter((e) => e["id"] === "org/repo/m.gguf");
    expect(collidedEntries).toHaveLength(2);
    for (const entry of collidedEntries) {
      expect(entry).toMatchObject({
        state: "unavailable",
        autoLoadEligible: false,
        reason: "alias-collision",
      });
    }

    const disabled = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [runManifest("run-off", { enabled: false })],
      liveModelIds: new Set<string>(),
      workloadPhase: leasePhaseOf({ "run-off": "draining" }),
    });
    expect(disabled).toMatchObject([
      {
        id: "org/repo/run.gguf",
        workload: "run-off",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "disabled",
        autoLoadEligible: false,
      },
    ]);
  });

  test("a workloadPhase hook that throws for one workload degrades only that claim", async () => {
    // Kills: rethrowing from the catch in phaseForWorkload.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [
        runManifest("run-boom", { target: { kind: "rel", value: "org/repo/boom.gguf" } }),
        runManifest("run-drain", { target: { kind: "rel", value: "org/repo/drain.gguf" } }),
        runManifest("run-load", { target: { kind: "rel", value: "org/repo/load.gguf" } }),
      ],
      liveModelIds: new Set(["org/repo/boom.gguf", "org/repo/load.gguf"]),
      workloadPhase: (workload: string): LeasePhase | undefined => {
        if (workload === "run-boom") throw new Error("lease registry unavailable");
        return leasePhaseOf({ "run-drain": "draining", "run-load": "unloaded" })(workload);
      },
    });

    expect(entries).toMatchObject([
      {
        id: "org/repo/boom.gguf",
        workload: "run-boom",
        state: "ready",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/drain.gguf",
        workload: "run-drain",
        state: "draining",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/load.gguf",
        workload: "run-load",
        state: "loading",
        autoLoadEligible: false,
      },
    ]);
  });

  test("every phase-projected entry passes DeclaredModelEntryV1Schema", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [],
      modelRuns: [
        runManifest("run-drain", { target: { kind: "rel", value: "org/repo/drain.gguf" } }),
        runManifest("run-load", { target: { kind: "rel", value: "org/repo/load.gguf" } }),
      ],
      liveModelIds: new Set(["org/repo/load.gguf"]),
      workloadPhase: leasePhaseOf({ "run-drain": "draining", "run-load": "unloaded" }),
    });

    expect(entries).toMatchObject([
      {
        id: "org/repo/drain.gguf",
        workload: "run-drain",
        state: "draining",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/load.gguf",
        workload: "run-load",
        state: "loading",
        autoLoadEligible: false,
      },
    ]);
    expect([...new Set(entries.map((e) => String(e["state"])))].sort()).toEqual([
      "draining",
      "loading",
    ]);

    const schema = declaredEntrySchema.DeclaredModelEntryV1Schema;
    expect(schema).toBeDefined();
    for (const entry of entries) {
      expect(schema!.safeParse(entry).success).toBe(true);
    }
  });

  test("a live id in warmingModelIds is loading, not ready", async () => {
    // Kills: the warmingModelIds input dropped or ignored in stateForClaim
    // (at base the live id projects 'ready').
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [],
      liveModelIds: new Set(["m.gguf"]),
      warmingModelIds: new Set(["m.gguf"]),
    });

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "loading",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
    ]);

    const schema = declaredEntrySchema.DeclaredModelEntryV1Schema;
    expect(schema).toBeDefined();
    for (const entry of entries) {
      expect(schema!.safeParse(entry).success).toBe(true);
    }
  });

  test("a warming id that is not live stays cold while a live warming id loads", async () => {
    // Kills: applying warmingModelIds without intersecting liveModelIds
    // (the non-live id would turn 'loading'), and dropping the input
    // entirely (the live id stays 'ready' at base).
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [],
      liveModelIds: new Set(["org/repo/m.gguf"]),
      warmingModelIds: new Set(["m.gguf", "org/repo/m.gguf"]),
    });

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "loading",
        autoLoadEligible: false,
      },
    ]);
  });

  test("collision, disabled and draining take precedence over warmingModelIds", async () => {
    // Kills: ordering the warming check ahead of the collided / disabled /
    // lease-phase checks in stateForClaim. The plain live+warming 'm.gguf'
    // keeps the case RED at base, where the input is ignored and it stays
    // 'ready'.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const liveAndWarming = new Set([
      "m.gguf",
      "org/repo/m.gguf",
      "org/repo/off.gguf",
      "org/repo/drain.gguf",
    ]);
    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [
        runManifest("run-b", { target: { kind: "rel", value: "org/repo/m.gguf" } }),
        runManifest("run-off", {
          enabled: false,
          target: { kind: "rel", value: "org/repo/off.gguf" },
        }),
        runManifest("run-drain", { target: { kind: "rel", value: "org/repo/drain.gguf" } }),
      ],
      liveModelIds: liveAndWarming,
      warmingModelIds: liveAndWarming,
      workloadPhase: leasePhaseOf({ "run-drain": "draining" }),
    });

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "loading",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/drain.gguf",
        workload: "run-drain",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "draining",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "unavailable",
        autoLoadEligible: false,
        reason: "alias-collision",
      },
      {
        id: "org/repo/m.gguf",
        workload: "run-b",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "unavailable",
        autoLoadEligible: false,
        reason: "alias-collision",
      },
      {
        id: "org/repo/off.gguf",
        workload: "run-off",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "disabled",
        autoLoadEligible: false,
      },
    ]);
  });

  test("guard: omitting warmingModelIds keeps live ids ready", async () => {
    // Guard: passes at base — no warming input means live→ready exactly as
    // before the parameter existed.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const entries = mod.buildDeclaredModelEntries!({
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [],
      liveModelIds: new Set(["m.gguf"]),
    });

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "ready",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "cold",
        autoLoadEligible: true,
      },
    ]);
  });

  test("a workload in withdrawnWorkloads is draining even with a live route and no lease phase", async () => {
    // Kills: stateForClaim ignoring withdrawnWorkloads (at base the live ids
    // project 'ready').
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const input: BuildDeclaredModelEntriesInput = {
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [],
      liveModelIds: new Set(["m.gguf", "org/repo/m.gguf"]),
      withdrawnWorkloads: new Set(["host-a"]),
    };
    const entries = mod.buildDeclaredModelEntries!(input);

    expect(entries).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "draining",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "draining",
        autoLoadEligible: false,
      },
    ]);
  });

  test("collision and disabled take precedence over withdrawnWorkloads", async () => {
    // Kills: placing the withdrawn check above the collided/disabled checks
    // in stateForClaim. The plain withdrawn 'm.gguf' claim keeps the case
    // RED at base, where the input is ignored and it stays 'cold'.
    const mod = await residencyCatalog();
    expect(typeof mod.buildDeclaredModelEntries).toBe("function");

    const collidedInput: BuildDeclaredModelEntriesInput = {
      nodeName: "local",
      modelHosts: [hostManifest("host-a")],
      modelRuns: [runManifest("run-b", { target: { kind: "rel", value: "org/repo/m.gguf" } })],
      liveModelIds: new Set<string>(),
      withdrawnWorkloads: new Set(["host-a", "run-b"]),
    };
    const collided = mod.buildDeclaredModelEntries!(collidedInput);

    expect(collided).toMatchObject([
      {
        id: "m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "draining",
        autoLoadEligible: false,
      },
      {
        id: "org/repo/m.gguf",
        workload: "host-a",
        kind: "ModelHost",
        ownerNodeId: "local",
        state: "unavailable",
        autoLoadEligible: false,
        reason: "alias-collision",
      },
      {
        id: "org/repo/m.gguf",
        workload: "run-b",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "unavailable",
        autoLoadEligible: false,
        reason: "alias-collision",
      },
    ]);

    const disabledInput: BuildDeclaredModelEntriesInput = {
      nodeName: "local",
      modelHosts: [],
      modelRuns: [runManifest("run-off", { enabled: false })],
      liveModelIds: new Set<string>(),
      withdrawnWorkloads: new Set(["run-off"]),
    };
    const disabled = mod.buildDeclaredModelEntries!(disabledInput);

    expect(disabled).toMatchObject([
      {
        id: "org/repo/run.gguf",
        workload: "run-off",
        kind: "ModelRun",
        ownerNodeId: "local",
        state: "disabled",
        autoLoadEligible: false,
      },
    ]);
  });
});

describe("listDeclaredModels", () => {
  test("reads ModelHost and ModelRun YAML, skipping NodeRun and unparseable files", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.listDeclaredModels).toBe("function");

    const dir = mkdtempSync(join(tmpdir(), "llamactl-declared-catalog-"));
    try {
      writeFileSync(join(dir, "host-a.yaml"), stringifyYaml(hostManifest("host-a")));
      writeFileSync(
        join(dir, "run-b.yaml"),
        stringifyYaml(runManifest("run-b", { extraArgs: ["--alias", "fast-a"] })),
      );
      writeFileSync(join(dir, "node-c.yaml"), NODE_RUN_YAML);
      writeFileSync(join(dir, "broken.yaml"), "kind: ModelRun\nspec: [unterminated\n");

      const entries = mod.listDeclaredModels!({
        dir,
        nodeName: "local",
        liveModelIds: new Set<string>(),
      });

      expect(entries).toMatchObject([
        { id: "fast-a", workload: "run-b", kind: "ModelRun" },
        { id: "m.gguf", workload: "host-a", kind: "ModelHost" },
        { id: "org/repo/m.gguf", workload: "host-a", kind: "ModelHost" },
        { id: "org/repo/run.gguf", workload: "run-b", kind: "ModelRun" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns [] for a missing dir", async () => {
    const mod = await residencyCatalog();
    expect(typeof mod.listDeclaredModels).toBe("function");

    const dir = mkdtempSync(join(tmpdir(), "llamactl-declared-catalog-"));
    try {
      const entries = mod.listDeclaredModels!({
        dir: join(dir, "does-not-exist"),
        nodeName: "local",
        liveModelIds: new Set<string>(),
      });

      expect(entries).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("listDeclaredModels forwards workloadPhase", async () => {
    // Kills: listDeclaredModels dropping the workloadPhase input instead of
    // threading it into buildDeclaredModelEntries.
    const mod = await residencyCatalog();
    expect(typeof mod.listDeclaredModels).toBe("function");

    const dir = mkdtempSync(join(tmpdir(), "llamactl-declared-catalog-"));
    try {
      writeFileSync(
        join(dir, "run-a.yaml"),
        stringifyYaml(runManifest("run-a", { target: { kind: "rel", value: "org/repo/a.gguf" } })),
      );

      const entries = mod.listDeclaredModels!({
        dir,
        nodeName: "local",
        liveModelIds: new Set<string>(),
        workloadPhase: leasePhaseOf({ "run-a": "draining" }),
      });

      expect(entries).toMatchObject([
        {
          id: "org/repo/a.gguf",
          workload: "run-a",
          kind: "ModelRun",
          ownerNodeId: "local",
          state: "draining",
          autoLoadEligible: false,
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("listDeclaredModels forwards warmingModelIds", async () => {
    // Kills: listDeclaredModels dropping the warmingModelIds input instead
    // of threading it into buildDeclaredModelEntries (at base the live id
    // stays 'ready').
    const mod = await residencyCatalog();
    expect(typeof mod.listDeclaredModels).toBe("function");

    const dir = mkdtempSync(join(tmpdir(), "llamactl-declared-catalog-"));
    try {
      writeFileSync(join(dir, "host-a.yaml"), stringifyYaml(hostManifest("host-a")));

      const entries = mod.listDeclaredModels!({
        dir,
        nodeName: "local",
        liveModelIds: new Set(["m.gguf"]),
        warmingModelIds: new Set(["m.gguf"]),
      });

      expect(entries).toMatchObject([
        {
          id: "m.gguf",
          workload: "host-a",
          kind: "ModelHost",
          ownerNodeId: "local",
          state: "loading",
          autoLoadEligible: false,
        },
        {
          id: "org/repo/m.gguf",
          workload: "host-a",
          kind: "ModelHost",
          ownerNodeId: "local",
          state: "cold",
          autoLoadEligible: true,
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("listDeclaredModels forwards withdrawnWorkloads", async () => {
    // Kills: listDeclaredModels dropping the field instead of threading it
    // into buildDeclaredModelEntries (at base the live id stays 'ready').
    const mod = await residencyCatalog();
    expect(typeof mod.listDeclaredModels).toBe("function");

    const dir = mkdtempSync(join(tmpdir(), "llamactl-declared-catalog-"));
    try {
      writeFileSync(
        join(dir, "run-a.yaml"),
        stringifyYaml(runManifest("run-a", { target: { kind: "rel", value: "org/repo/a.gguf" } })),
      );

      const input: ListDeclaredModelsInput = {
        dir,
        nodeName: "local",
        liveModelIds: new Set(["org/repo/a.gguf"]),
        withdrawnWorkloads: new Set(["run-a"]),
      };
      const entries = mod.listDeclaredModels!(input);

      expect(entries).toMatchObject([
        {
          id: "org/repo/a.gguf",
          workload: "run-a",
          kind: "ModelRun",
          ownerNodeId: "local",
          state: "draining",
          autoLoadEligible: false,
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("unified ingress", () => {
  test("a declared cold pin returns 503 model_not_loaded through the unified proxy", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "llamactl-cold-unified-"));
    const stubCalls: string[] = [];
    const stub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req: Request): Response {
        stubCalls.push(`${req.method} ${new URL(req.url).pathname}`);
        return Response.json({ ok: true });
      },
    });
    try {
      const runtimeDir = join(sandbox, "runtime");
      mkdirSync(runtimeDir, { recursive: true });
      process.env["DEV_STORAGE"] = join(sandbox, "dev-storage");
      process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
      process.env["LLAMACTL_WORKLOADS_DIR"] = join(sandbox, "workloads");
      process.env["LLAMACTL_CONFIG"] = join(sandbox, "missing-kubeconfig.yaml");
      const resolved = resolveEnv({
        DEV_STORAGE: join(sandbox, "dev-storage"),
        LOCAL_AI_RUNTIME_DIR: runtimeDir,
        LLAMA_CPP_HOST: "127.0.0.1",
        LLAMA_CPP_PORT: String(stub.port ?? 0),
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? "/tmp",
      });
      const proxy = createProxy({ env: { LLAMACTL_UNIFIED_PROXY: "1" }, resolved });
      expect(proxy.unifiedEnabled).toBe(true);
      declaredSeam.setDeclaredModelSource?.(() => [declaredModelEntry("cold/model-a.gguf")]);

      const res = await proxy.handleRequest(
        new Request("http://local/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "cold/model-a.gguf",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );

      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("model_not_loaded");
      expect(stubCalls).toHaveLength(0);
    } finally {
      await stub.stop(true);
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
