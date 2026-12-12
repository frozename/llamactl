// Part of #517
// RED tests pinning hostedModels[0].rel normalization in `llamactl admit
// measure`'s pre-spawn exclusive-group refusal for ModelHost manifests. At
// the pinned base the oMLX branch looks up only the raw spelling, so `./`,
// doubled separators, and in-root dot-dots miss the catalog row and the
// marker binary runs. Post-fix the spelling resolves under the models root
// before lookup; spellings escaping that root stay raw.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";
import type { SpawnSyncReturns } from "node:child_process";

import { catalog } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const BIN = join(import.meta.dir, "../src/bin.ts");
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const REFUSAL =
  "admit measure: residency lifecycle refused test-measure-host downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready";

let tmp = "";
let storePath = "";
let cachePath = "";
let modelsDir = "";
let markerPath = "";
let binaryPath = "";
let yamlDir = "";

function seedPathTo(target: ResidencyState): ResidencyState[] {
  switch (target) {
    case "downloaded":
      return ["downloaded"];
    case "loading":
      return ["downloaded", "loading"];
    case "warming":
      return ["downloaded", "loading", "warming"];
    case "ready":
      return ["downloaded", "loading", "warming", "ready"];
    case "draining":
      return ["downloaded", "loading", "warming", "ready", "draining"];
    case "unloading":
      return ["downloaded", "loading", "warming", "ready", "draining", "unloading"];
    case "failed":
      return ["downloaded", "loading", "failed"];
    case "unavailable":
      throw new Error(`no seed path to residency state ${target}`);
  }
}

function seedReady(model: string): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    for (const to of seedPathTo("ready")) {
      const result = store.transitionResidencyState({
        fenceToken: fence.fenceToken,
        model,
        ...(to === "loading" ? { group: GROUP } : {}),
        to,
        expectedVersion: store.getResidencyState(model)?.version ?? 0,
        nowMs: NOW,
      });
      expect(result.ok).toBe(true);
    }
  } finally {
    store.close();
  }
}

function seedSwitchOp(): void {
  const store = openResidencyOperationStore({ path: storePath });
  try {
    const fence = store.claimOwnership({
      ownerId: RESIDENCY_APPLY_PROFILE_FENCE_OWNER,
      incarnation: "seed",
    });
    const begun = store.beginOperation({
      fenceToken: fence.fenceToken,
      operationId: "op-switch",
      model: "profile-switch:local",
      targetState: "x",
      desiredRevision: 1,
      reservationGiB: 0,
      nowMs: NOW,
    });
    expect(begun.ok).toBe(true);
  } finally {
    store.close();
  }
}

function buildModelHostYaml(labelsYaml: string, modelRel: string): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelHost",
    "metadata:",
    "  name: test-measure-host",
    "  labels:",
    labelsYaml,
    "spec:",
    "  engine: omlx",
    "  node: local",
    "  enabled: true",
    `  binary: "${binaryPath}"`,
    "  timeoutSeconds: 1",
    "  resources:",
    "    expectedMemoryGiB: 2",
    "  hostedModels:",
    `    - rel: ${modelRel}`,
    "  extraArgs: []",
  ].join("\n");
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

function runMeasure(
  yamlPath: string,
  port: number,
  envOverrides: Record<string, string> = {},
): SpawnSyncReturns<string> {
  return spawnSync("bun", [BIN, "admit", "measure", yamlPath, `--port=${String(port)}`], {
    encoding: "utf8",
    env: {
      ...process.env,
      LLAMACTL_RESIDENCY_STORE: storePath,
      LLAMACTL_MEASURED_MEMORY_PATH: cachePath,
      LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing-custom-catalog.tsv"),
      LLAMA_CPP_MODELS: modelsDir,
      ...envOverrides,
    },
    timeout: 15_000,
  });
}

type CustomRow = Parameters<typeof catalog.formatCatalogRow>[0];

function customRow(input: { id: string; rel: string; residencyGroup?: string }): CustomRow {
  return {
    id: input.id,
    label: input.id,
    family: "custom",
    class: "custom",
    scope: "test",
    rel: input.rel,
    repo: `test/${input.id}`,
    format: "gguf",
    ...(input.residencyGroup !== undefined ? { residencyGroup: input.residencyGroup } : {}),
  };
}

function writeCustomRows(path: string, rows: readonly CustomRow[]): void {
  writeFileSync(path, `${rows.map((row) => catalog.formatCatalogRow(row)).join("\n")}\n`);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-admit-measure-modelhost-exclusive-"));
  storePath = join(tmp, "residency", "operations.sqlite");
  cachePath = join(tmp, "measured-memory.json");
  modelsDir = join(tmp, "models");
  markerPath = join(tmp, "marker");
  yamlDir = join(tmp, "yaml");
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(yamlDir, { recursive: true });
  binaryPath = join(tmp, "marker-server.sh");
  writeFileSync(binaryPath, `#!/bin/sh\necho ran >> "${markerPath}"\nexit 1\n`);
  chmodSync(binaryPath, 0o755);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("#517 admit measure ModelHost normalized-rel exclusive-group refusal", () => {
  test("H1: a leading-dot-slash hosted rel refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "h1.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", `./${GLM_REL}`));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  test("H2: a doubled-separator hosted rel refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "h2.yaml");
    writeFileSync(
      yamlPath,
      buildModelHostYaml(
        "    {}",
        "GLM-5.3-Flash-AJ-GGUF//AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf",
      ),
    );
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  test("H3: an interior dot-dot hosted rel refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "h3.yaml");
    writeFileSync(
      yamlPath,
      buildModelHostYaml(
        "    {}",
        "GLM-5.3-Flash-AJ-GGUF/x/../AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf",
      ),
    );
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  test("H4: a leading-dot-slash hosted rel refuses while a profile switch is in flight", async () => {
    seedSwitchOp();
    const yamlPath = join(yamlDir, "h4.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", `./${GLM_REL}`));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "admit measure: residency lifecycle refused test-measure-host: profile switch in flight on this node; retry after it settles",
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  test("G1: a hosted rel escaping the models root stays unmapped", async () => {
    seedReady("qwen-prod");
    const catalogPath = join(tmp, "custom-catalog.tsv");
    writeCustomRows(catalogPath, [
      customRow({ id: "escape-row", rel: "../elsewhere/x.gguf", residencyGroup: GROUP }),
    ]);
    const yamlPath = join(yamlDir, "g1.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", "sub/../../elsewhere/x.gguf"));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogPath });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);

  test("G2: a custom catalog row keyed on the raw spelling still refuses", async () => {
    seedReady("qwen-prod");
    const catalogPath = join(tmp, "custom-catalog.tsv");
    writeCustomRows(catalogPath, [
      customRow({ id: "raw-only-row", rel: "./custom/host-model", residencyGroup: GROUP }),
    ]);
    const yamlPath = join(yamlDir, "g2.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", "./custom/host-model"));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogPath });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  test("G3: an undeclared residency-group label still wins over the catalog row", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "g3.yaml");
    writeFileSync(
      yamlPath,
      buildModelHostYaml("    llamactl.io/residency-group: other-undeclared", `./${GLM_REL}`),
    );
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);
});
