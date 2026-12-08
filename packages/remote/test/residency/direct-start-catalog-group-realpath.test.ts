// Part of #517
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

/**
 * RED tests pinning realpath resolution in direct ModelHost/serverStart
 * catalog-group fallback. Every model file exists through symlinks, ModelRun
 * starts end at the missing empty-bin llama-server, and ModelHosts end at the
 * external-bind refusal, so no process ever spawns.
 */
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import {
  defaultResidencyStorePath,
  openResidencyOperationStore,
  type ResidencyLifecycleStore,
  type ResidencyOperationStore,
  type ResidencyStateRecord,
} from "../../src/residency/store.js";
import { directResidencyGroup, router } from "../../src/router.js";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";
import { parseModelHost, saveModelHost } from "../../src/workload/modelhost-store.js";
import { ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

const GROUP = "z13-large-gpu";
const OTHER_GROUP = "m4-other";
const GROUP_LABEL = "llamactl.io/residency-group";
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const DIR_ALIAS = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const FILE_ALIAS = "aliases/glm.gguf";
const ESCAPE_REENTER = "../outside-link/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const NORM_REENTER =
  "sub/../../outside-link/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const ESCAPE_ROW_REL = "../elsewhere/Out-GGUF/out.gguf";
const ESCAPE_LINK_REL = "escape-link/Out-GGUF/out.gguf";
const GROUPED_META = `{"residencyGroup":"${GROUP}"}`;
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
let realModels = "";
let models = "";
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

async function startRun(workload: string, target: string): Promise<RunStartResult> {
  const stream = await router.createCaller({}).serverStart({ workload, target });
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

function writeCustomCatalog(rows: readonly (readonly [string, string, string])[]): void {
  const catalogFile = join(root, "custom-catalog.tsv");
  writeFileSync(
    catalogFile,
    rows
      .map(
        ([id, rel, meta]) =>
          `${id}\t${id}\tcustom\tcustom\tcustom\t${rel}\tlocal/${id}\tgguf\t${meta}\n`,
      )
      .join(""),
  );
  Object.assign(process.env, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
}

function seedEscapeFixture(): void {
  const outDir = join(root, "elsewhere", "Out-GGUF");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "out.gguf"), "fixture");
  symlinkSync(join(root, "elsewhere"), join(realModels, "escape-link"));
  expect(relative(realpathSync(models), realpathSync(join(realModels, ESCAPE_LINK_REL)))).toBe(
    ESCAPE_ROW_REL,
  );
  writeCustomCatalog([["escape-row", ESCAPE_ROW_REL, GROUPED_META]]);
  seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);
}

beforeEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  root = mkdtempSync(join(tmpdir(), "llamactl-direct-start-realpath-"));
  realModels = join(root, "realModels");
  models = join(root, "models");
  workloadsDir = join(root, "workloads");
  fakeBinary = join(root, "fake-omlx");
  nextPort = 18120;
  const binDir = join(root, "bin");
  mkdirSync(realModels, { recursive: true });
  mkdirSync(workloadsDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const modelPath = join(realModels, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "fixture");
  symlinkSync(realModels, models);
  symlinkSync(join(realModels, "GLM-5.3-Flash-AJ-GGUF"), join(realModels, "glm-alias"));
  mkdirSync(join(realModels, "aliases"), { recursive: true });
  symlinkSync(join(realModels, GLM_REL), join(realModels, "aliases", "glm.gguf"));
  symlinkSync(join(realModels, "GLM-5.3-Flash-AJ-GGUF"), join(root, "outside-link"));
  writeFileSync(fakeBinary, "");
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(root, "residency", "operations.sqlite"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LLAMA_CPP_MODELS: models,
    LLAMA_CPP_BIN: binDir,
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

describe("direct start catalog residency-group realpaths", () => {
  test("R1: a stored ModelRun on a directory alias uses the canonical catalog group", async () => {
    const name = "glm-run-dir-alias";
    writeRun(name, DIR_ALIAS);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, DIR_ALIAS), name);
  });

  test("R2: a stored ModelRun on a file alias uses the canonical catalog group", async () => {
    const name = "glm-run-file-alias";
    writeRun(name, FILE_ALIAS);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, FILE_ALIAS), name);
  });

  test("R3: a stored ModelRun on a lexical escape that re-enters models is refused", async () => {
    const name = "glm-run-escape-reenter";
    writeRun(name, ESCAPE_REENTER);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, ESCAPE_REENTER), name);
  });

  test("R4: a normalisation-changing lexical escape that re-enters models is refused", async () => {
    const name = "glm-run-norm-reenter";
    writeRun(name, NORM_REENTER);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, NORM_REENTER), name);
  });

  test("R5: an unstored ad-hoc ModelRun on a directory alias is refused", async () => {
    const name = "glm-run-adhoc-alias";
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectRunRefusal(await startRun(name, DIR_ALIAS), name);
  });

  test("R6: the realpath ModelRun catalog group reaches the lifecycle row", async () => {
    const name = "glm-run-row-alias";
    writeRun(name, DIR_ALIAS);
    seed([]);

    const result = await startRun(name, DIR_ALIAS);

    expect(result.ok).toBe(false);
    expect(result.error ?? "").toMatch(/^llama-server binary not found:/);
    expect(readState(name)).toMatchObject({ state: "failed", group: GROUP });
  });

  test("R7: a stored ModelHost on a directory alias uses the canonical catalog group", async () => {
    const name = "glm-host-dir-alias";
    writeHost(name, DIR_ALIAS);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectHostRefusal(await startWorkload(name), name);
  });

  test("R8: an unstored inline ModelHost on a file alias is refused", async () => {
    const name = "glm-host-file-alias";
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    expectHostRefusal(await startWorkload(name, inlineHost(name, FILE_ALIAS)), name);
  });

  test("R9: the realpath ModelHost catalog group reaches the lifecycle row", async () => {
    const name = "glm-host-row-escape";
    writeHost(name, ESCAPE_REENTER);
    seed([]);

    const result = await startWorkload(name);

    expect(result.ok).toBe(false);
    expect(result.error).toBe(bindRefusal(name));
    expect(readState(name)).toMatchObject({ state: "failed", group: GROUP });
  });

  test("R10: directResidencyGroup resolves an inline directory alias", () => {
    expect(directResidencyGroup("no-such-host", undefined, { inlineRel: DIR_ALIAS })).toBe(GROUP);
  });

  test("G1: a symlink that realpaths outside the models root remains unmapped", async () => {
    seedEscapeFixture();
    const hostName = "escape-host";
    const runName = "escape-run";
    writeHost(hostName, ESCAPE_LINK_REL);
    writeRun(runName, ESCAPE_LINK_REL);

    const host = await startWorkload(hostName);
    const run = await startRun(runName, ESCAPE_LINK_REL);

    expect(host.ok).toBe(false);
    expect(host.error).toBe(bindRefusal(hostName));
    expect(readState(hostName)).toMatchObject({ state: "failed", group: null });
    expect(run.ok).toBe(false);
    expect(run.error ?? "").toMatch(/^llama-server binary not found:/);
    expect(readState(runName)).toMatchObject({ state: "failed", group: null });
    expectPeerReady();
  });

  test("G2: a dangling symlink stays unmapped and never throws", async () => {
    symlinkSync(join(root, "missing.gguf"), join(realModels, "dangling.gguf"));
    const hostName = "dangling-host";
    const runName = "dangling-run";
    writeHost(hostName, "dangling.gguf");
    writeRun(runName, "dangling.gguf");
    seed([]);

    const host = await startWorkload(hostName);
    const run = await startRun(runName, "dangling.gguf");

    expect(host.ok).toBe(false);
    expect(host.error).toBe(bindRefusal(hostName));
    expect(readState(hostName)).toMatchObject({ state: "failed", group: null });
    expect(run.ok).toBe(false);
    expect(run.error ?? "").toMatch(/^Model file not found:/);
    expect(readState(runName)).toMatchObject({ state: "failed", group: null });
  });

  test("G3: an ungrouped lexical catalog row decides before the realpath row", async () => {
    writeCustomCatalog([["alias-ungrouped", DIR_ALIAS, "{}"]]);
    const name = "glm-run-lexical-row";
    writeRun(name, DIR_ALIAS);
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    const result = await startRun(name, DIR_ALIAS);

    expect(result.ok).toBe(false);
    expect(result.error ?? "").toMatch(/^llama-server binary not found:/);
    expect(result.error).not.toBe(refusal(name));
    expect(readState(name)).toMatchObject({ state: "failed", group: null });
    expectPeerReady();
  });

  test("G3b: an ungrouped lexical catalog row decides before the realpath row for a ModelHost", () => {
    writeCustomCatalog([["alias-ungrouped", DIR_ALIAS, "{}"]]);
    writeHost("glm-host-lexical-row", DIR_ALIAS);

    expect(
      directResidencyGroup("no-such-host", undefined, { inlineRel: DIR_ALIAS }),
    ).toBeUndefined();
    expect(
      directResidencyGroup("glm-host-lexical-row", undefined, { inlineRel: undefined }),
    ).toBeUndefined();
  });

  test("G4: residency-group labels win over the realpath catalog row", async () => {
    const hostName = "glm-host-labelled-alias";
    const runName = "glm-run-labelled-alias";
    writeHost(hostName, DIR_ALIAS, OTHER_GROUP);
    writeRun(runName, DIR_ALIAS, { [GROUP_LABEL]: OTHER_GROUP });
    seed([{ model: "peer-qwen", target: "ready", group: GROUP }]);

    const host = await startWorkload(hostName);
    const run = await startRun(runName, DIR_ALIAS);

    expect(host.ok).toBe(false);
    expect(host.error).toBe(bindRefusal(hostName));
    expect(readState(hostName)).toMatchObject({ state: "failed", group: null });
    expect(run.ok).toBe(false);
    expect(run.error ?? "").toMatch(/^llama-server binary not found:/);
    expect(readState(runName)).toMatchObject({ state: "failed", group: null });
    expectPeerReady();
  });

  test("G5: the stop path stays label-only for an aliased hosted rel", () => {
    writeHost("glm-host", DIR_ALIAS);

    expect(directResidencyGroup("glm-host", undefined)).toBeUndefined();
  });
});
