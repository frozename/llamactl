import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

/**
 * #517 — RED tests pinning relative-spelling normalization in the direct
 * ModelHost/serverStart catalog-group fallback. Spellings that canonicalize
 * inside the models root must reach the builtin z13 row before the fenced
 * start runs; spellings that escape the root stay unmapped. ModelHosts bind
 * 0.0.0.0 without allowExternalBind and ModelRun targets are missing .gguf
 * files, so no process ever spawns.
 */
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ManagedLaunchAdmission } from "../../src/residency/managed-launch-admission.js";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import {
  defaultResidencyStorePath,
  openResidencyOperationStore,
  type ResidencyLifecycleStore,
  type ResidencyOperationStore,
  type ResidencyStateRecord,
} from "../../src/residency/store.js";
import { router } from "../../src/router.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { parseModelHost, saveModelHost } from "../../src/workload/modelhost-store.js";
import { ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

const GROUP = "z13-large-gpu";
const OTHER_GROUP = "m4-other";
const GROUP_LABEL = "llamactl.io/residency-group";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const DOT_REL = `./${GLM_REL}`;
const DBL_REL = GLM_REL.replace("/", "//");
const DD_REL = `GLM-5.3-Flash-AJ-GGUF/../${GLM_REL}`;
const ESCAPE_REL = `sub/../../${GLM_REL}`;
const NOW = 1_000_000_000;

type Store = ResidencyOperationStore & ResidencyLifecycleStore;
type SeedRow = { model: string; target: ResidencyState; group?: string };
type HostResult = { ok: boolean; pid: number | null; error?: string };
type HostManifest = ReturnType<typeof parseModelHost>;
type RunStartResult = {
  ok: boolean;
  pid: number | null;
  endpoint: string;
  advertisedEndpoint: string;
  tunedProfile: string | null;
  retried: boolean;
  error?: string;
};

const originalEnv = { ...process.env };
let root = "";
let workloadsDir = "";
let fakeBinary = "";
let nextPort = 0;

const storePath = (): string => defaultResidencyStorePath();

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

function seed(rows: readonly SeedRow[]): void {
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
        });
        expect(result.ok).toBe(true);
      }
    }
  } finally {
    store.close();
  }
}

function withStore<T>(fn: (store: Store) => T): T {
  const store = openResidencyOperationStore({ path: storePath() });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function readState(model: string): ResidencyStateRecord | null {
  return withStore((store) => store.getResidencyState(model));
}

function hostYaml(name: string, rel: string, group?: string): string {
  const port = nextPort;
  nextPort += 1;
  const labels = group === undefined ? "" : `  labels:\n    ${GROUP_LABEL}: ${group}\n`;
  return `
apiVersion: llamactl/v1
kind: ModelHost
metadata:
  name: ${name}
${labels}spec:
  engine: omlx
  node: local
  enabled: true
  binary: ${fakeBinary}
  endpoint:
    host: 0.0.0.0
    port: ${String(port)}
  hostedModels:
    - rel: ${rel}
`;
}

function writeHost(name: string, rel: string, group?: string): void {
  saveModelHost(parseModelHost(hostYaml(name, rel, group)), workloadsDir);
}

function inlineHost(name: string, rel: string, group?: string): HostManifest {
  return parseModelHost(hostYaml(name, rel, group));
}

function writeRun(
  name: string,
  target: string,
  labels: Readonly<Record<string, string>> = {},
): void {
  saveWorkload(
    ModelRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name, labels },
      spec: {
        node: "local",
        enabled: true,
        target: { kind: "rel", value: target },
      },
    }),
    workloadsDir,
  );
}

async function startWorkload(workload: string, manifest?: HostManifest): Promise<HostResult> {
  const stream = await router.createCaller({}).modelHostStart({
    workload,
    ...(manifest !== undefined ? { manifest } : {}),
  });
  let result: HostResult | undefined;
  for await (const event of stream) {
    const done = event as { type?: string; result?: HostResult } | null;
    if (done?.type === "done" && done.result !== undefined) {
      result = done.result;
    }
  }
  if (result === undefined) {
    throw new Error(`modelHostStart(${workload}) stream ended without a done event`);
  }
  return result;
}

async function startRun(
  workload: string,
  target: string,
  managed?: ManagedLaunchAdmission,
): Promise<RunStartResult> {
  const stream = await router
    .createCaller(managed === undefined ? {} : { managedLaunchAdmission: managed })
    .serverStart({
      workload,
      target,
      ...(managed === undefined
        ? {}
        : { binary: fakeBinary, endpoint: { host: "127.0.0.1", port: nextPort++ } }),
    });
  let result: RunStartResult | undefined;
  for await (const event of stream) {
    const done = event as { type?: string; result?: RunStartResult } | null;
    if (done?.type === "done" && done.result !== undefined) {
      result = done.result;
    }
  }
  if (result === undefined) {
    throw new Error(`serverStart(${workload}) stream ended without a done event`);
  }
  return result;
}

function bindRefusal(name: string): string {
  return `refusing to bind ModelHost ${name} to 0.0.0.0 without \`allowExternalBind: true\` in the workload spec`;
}

function refusal(name: string): string {
  return `residency lifecycle refused ${name} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by peer-qwen in state ready`;
}

function expectPeerReady(): void {
  expect(readState("peer-qwen")?.state).toBe("ready");
}

function expectHostRefusal(result: HostResult, name: string): void {
  expect(result.ok).toBe(false);
  expect(result.pid).toBeNull();
  expect(result.error).toBe(refusal(name));
  expectPeerReady();
}

function expectRunRefusal(result: RunStartResult, name: string): void {
  expect(result.ok).toBe(false);
  expect(result.pid).toBeNull();
  expect(result.error).toBe(refusal(name));
  expectPeerReady();
}

function writeUngroupedRawGlmCatalog(): void {
  const catalogFile = join(root, "custom-catalog.tsv");
  writeFileSync(
    catalogFile,
    `raw-glm\traw-glm\tcustom\tcustom\tcustom\t${DOT_REL}\tlocal/raw-glm\tgguf\n`,
  );
  Object.assign(process.env, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
}

function writeGroupedRawCustomCatalog(): void {
  const catalogFile = join(root, "custom-catalog.tsv");
  writeFileSync(
    catalogFile,
    `raw-custom\traw-custom\tcustom\tcustom\tcustom\t./custom/x.gguf\tlocal/raw-custom\tgguf\t{"residencyGroup":"${GROUP}"}\n`,
  );
  Object.assign(process.env, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
}

beforeEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  root = mkdtempSync(join(tmpdir(), "llamactl-direct-start-normalized-rel-"));
  workloadsDir = join(root, "workloads");
  fakeBinary = join(root, "fake-omlx");
  nextPort = 18120;
  mkdirSync(workloadsDir, { recursive: true });
  mkdirSync(join(root, "models"), { recursive: true });
  writeFileSync(fakeBinary, "");
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(root, "residency", "operations.sqlite"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_NODE_NAME: "local",
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "missing-custom-catalog.tsv"),
  });
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("direct start catalog residency-group normalized rels", () => {
  test("H1: a stored ModelHost whose hosted rel has a leading dot uses the canonical catalog group", async () => {
    const name = "glm-host-dot";
    writeHost(name, DOT_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectHostRefusal(await startWorkload(name), name);
  });

  test("H2: a stored ModelHost whose hosted rel repeats a separator uses the canonical catalog group", async () => {
    const name = "glm-host-dbl";
    writeHost(name, DBL_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectHostRefusal(await startWorkload(name), name);
  });

  test("H3: a stored ModelHost whose hosted rel has an interior dot-dot uses the canonical catalog group", async () => {
    const name = "glm-host-dd";
    writeHost(name, DD_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectHostRefusal(await startWorkload(name), name);
  });

  test("H4: an unstored inline ModelHost normalizes its leading-dot hosted rel before the group gate", async () => {
    const name = "glm-host-inline";
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectHostRefusal(await startWorkload(name, inlineHost(name, DOT_REL)), name);
  });

  test("H5: the normalized ModelHost catalog group reaches the lifecycle row", async () => {
    const name = "glm-host-row";
    writeHost(name, DOT_REL);
    seed([]);

    const result = await startWorkload(name);

    expect(result.ok).toBe(false);
    expect(result.error).toBe(bindRefusal(name));
    expect(readState(name)).toMatchObject({ state: "failed", group: GROUP });
  });

  test("R1: a stored ModelRun started with a leading-dot target uses the canonical catalog group", async () => {
    const name = "glm-run-dot";
    writeRun(name, DOT_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, DOT_REL), name);
  });

  test("R2: a stored ModelRun started with a repeated-separator target uses the canonical catalog group", async () => {
    const name = "glm-run-dbl";
    writeRun(name, DBL_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, DBL_REL), name);
  });

  test("R3: a stored ModelRun started with an interior dot-dot target uses the canonical catalog group", async () => {
    const name = "glm-run-dd";
    writeRun(name, DD_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, DD_REL), name);
  });

  test("R4: an unstored ad-hoc serverStart normalizes a leading-dot target before the group gate", async () => {
    const name = "glm-run-adhoc";
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, DOT_REL), name);
  });

  test("R5: the normalized ModelRun catalog group reaches the lifecycle row", async () => {
    const name = "glm-run-row";
    writeRun(name, DOT_REL);
    seed([]);

    const result = await startRun(name, DOT_REL);

    expect(result.ok).toBe(false);
    expect(result.error ?? "").toMatch(/^Model file not found:/);
    expect(readState(name)).toMatchObject({ state: "failed", group: GROUP });
  });

  test("R6: a managed ModelRun uses the canonical catalog group for its pinned target", async () => {
    const name = "glm-managed-run-dot";
    const modelPath = join(root, "models", GLM_REL);
    mkdirSync(dirname(modelPath), { recursive: true });
    writeFileSync(modelPath, "fixture");
    writeRun(name, DOT_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);
    const managed: ManagedLaunchAdmission = {
      async run(_request, _signal, start) {
        return await start(
          () => undefined,
          () => "UnexpectedSpawn",
        );
      },
    };

    expectRunRefusal(await startRun(name, DOT_REL, managed), name);
  });

  test("F2: the canonical builtin row wins over an ungrouped custom row keyed on the raw spelling", async () => {
    writeUngroupedRawGlmCatalog();
    const hostName = "glm-host-f2";
    const runName = "glm-run-f2";
    writeHost(hostName, DOT_REL);
    writeRun(runName, DOT_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    const host = await startWorkload(hostName);
    const run = await startRun(runName, DOT_REL);

    expectHostRefusal(host, hostName);
    expectRunRefusal(run, runName);
  });

  test("G1: a dot-dot spelling that escapes the models root remains unmapped", async () => {
    const hostName = "glm-host-escape";
    const runName = "glm-run-escape";
    writeHost(hostName, ESCAPE_REL);
    writeRun(runName, ESCAPE_REL);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    const host = await startWorkload(hostName);
    const run = await startRun(runName, ESCAPE_REL);

    expect(host.ok).toBe(false);
    expect(host.error).toBe(bindRefusal(hostName));
    expect(host.error).not.toBe(refusal(hostName));
    expect(run.ok).toBe(false);
    expect(run.error ?? "").toMatch(/^Model file not found:/);
    expect(run.error).not.toBe(refusal(runName));
    expectPeerReady();
  });

  test("G2: a grouped custom row keyed on the raw spelling still refuses after canonical lookup misses", async () => {
    writeGroupedRawCustomCatalog();
    const rel = "./custom/x.gguf";
    const hostName = "custom-host-raw";
    const runName = "custom-run-raw";
    writeHost(hostName, rel);
    writeRun(runName, rel);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    const host = await startWorkload(hostName);
    const run = await startRun(runName, rel);

    expectHostRefusal(host, hostName);
    expectRunRefusal(run, runName);
  });

  test("G3: a present residency-group label still wins over a dot-spelled catalog rel", async () => {
    const hostName = "glm-host-labelled";
    const runName = "glm-run-labelled";
    writeHost(hostName, DOT_REL, OTHER_GROUP);
    writeRun(runName, DOT_REL, { [GROUP_LABEL]: OTHER_GROUP });
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    const host = await startWorkload(hostName);
    const run = await startRun(runName, DOT_REL);

    expect(host.ok).toBe(false);
    expect(host.error).toBe(bindRefusal(hostName));
    expect(readState(hostName)).toMatchObject({ state: "failed", group: null });
    expect(run.ok).toBe(false);
    expect(run.error ?? "").toMatch(/^Model file not found:/);
    expect(readState(runName)).toMatchObject({ state: "failed", group: null });
  });
});
