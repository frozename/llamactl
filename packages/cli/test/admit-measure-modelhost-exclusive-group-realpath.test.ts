// Part of #517
// RED tests pinning realpath resolution in `llamactl admit measure`'s
// pre-spawn exclusive-group refusal for ModelHost manifests. At the pinned
// base the oMLX branch looks up only lexical spellings, so directory and file
// symlinks miss the builtin catalog row and the marker binary runs. Post-fix
// a target whose real path re-enters the real models root resolves to the real
// rel for the catalog lookup; real paths escaping that root stay unmapped.
// The hermetic subprocess harness is copied from
// admit-measure-exclusive-group-realpath.test.ts.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";
import type { SpawnSyncReturns } from "node:child_process";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../src/safe-fs.js";

const BIN = join(import.meta.dir, "../src/bin.ts");
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const DIR_ALIAS = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const FILE_ALIAS = "aliases/glm.gguf";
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

// Real-store seed of qwen-prod ready under the apply-profile fence owner —
// the same seeding rule the residency suites use.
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

// A nonterminal profile-switch operation and no lifecycle rows.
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

function customRow(id: string, rel: string, meta: string): string {
  return `${id}\t${id}\tcustom\tcustom\tcustom\t${rel}\tlocal/${id}\tgguf\t${meta}\n`;
}

function useCustomCatalog(rows: readonly string[]): string {
  const catalogFile = join(tmp, "custom-catalog.tsv");
  writeFileSync(catalogFile, rows.join(""));
  return catalogFile;
}

function linkGlmDirectory(): void {
  symlinkSync(join(modelsDir, "GLM-5.3-Flash-AJ-GGUF"), join(modelsDir, "glm-alias"), "dir");
}

function linkGlmFile(): void {
  const aliasDir = join(modelsDir, "aliases");
  mkdirSync(aliasDir, { recursive: true });
  symlinkSync(join(modelsDir, GLM_REL), join(aliasDir, "glm.gguf"), "file");
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-admit-measure-modelhost-realpath-"));
  storePath = join(tmp, "residency", "operations.sqlite");
  cachePath = join(tmp, "measured-memory.json");
  modelsDir = join(tmp, "models");
  markerPath = join(tmp, "marker");
  yamlDir = join(tmp, "yaml");
  // The models root is itself a symlink so every realpath test needs the root
  // resolved too, independent of whether the OS temp dir sits behind one.
  const realModelsDir = join(tmp, "models-store");
  mkdirSync(realModelsDir, { recursive: true });
  symlinkSync(realModelsDir, modelsDir, "dir");
  mkdirSync(yamlDir, { recursive: true });
  const glmPath = join(modelsDir, GLM_REL);
  mkdirSync(dirname(glmPath), { recursive: true });
  writeFileSync(glmPath, "");
  binaryPath = join(tmp, "marker-server.sh");
  writeFileSync(binaryPath, `#!/bin/sh\necho ran >> "${markerPath}"\nexit 1\n`);
  chmodSync(binaryPath, 0o755);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("#517 admit measure ModelHost realpath exclusive-group refusal", () => {
  // Kills: a gate that only canonicalizes lexically — the aliased directory
  // has no catalog row, so the occupied-group check never runs.
  test("R1: a directory-symlink spelling refuses before any spawn", async () => {
    seedReady("qwen-prod");
    linkGlmDirectory();
    const yamlPath = join(yamlDir, "r1.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", DIR_ALIAS));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: realpath handling for directory links only — a file symlink still
  // misses the builtin row and falls through to the spawn path.
  test("R2: a file-symlink spelling refuses before any spawn", async () => {
    seedReady("qwen-prod");
    linkGlmFile();
    const yamlPath = join(yamlDir, "r2.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", FILE_ALIAS));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: refusing every lexical escape before realpath resolution — this
  // spelling leaves the root lexically but re-enters it through the symlink.
  test("R3: a lexical escape that re-enters through a symlink refuses before any spawn", async () => {
    seedReady("qwen-prod");
    symlinkSync(modelsDir, join(tmp, "models-link"), "dir");
    const yamlPath = join(yamlDir, "r3.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", `../models-link/${GLM_REL}`));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: returning before the profile-switch check when the aliased
  // spelling has no lexical catalog row — realpath resolution must expose
  // the catalog group before the store snapshot is read.
  test("R4: a directory-symlink spelling refuses while a profile switch is in flight", async () => {
    seedSwitchOp();
    linkGlmDirectory();
    const yamlPath = join(yamlDir, "r4.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", DIR_ALIAS));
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

  // Kills: a fix that drops the escape check on the real rel — the symlink's
  // real path is outside the models root and must stay unmapped even when an
  // escaping catalog row is waiting on that spelling.
  test("G1: a real path escaping the models root stays unmapped", async () => {
    seedReady("qwen-prod");
    const outside = join(tmp, "elsewhere", "Out-GGUF", "out.gguf");
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, "");
    symlinkSync(outside, join(modelsDir, "out-link.gguf"), "file");
    const catalogFile = useCustomCatalog([
      customRow(
        "escape-real",
        "../elsewhere/Out-GGUF/out.gguf",
        '{"residencyGroup":"z13-large-gpu"}',
      ),
    ]);
    const yamlPath = join(yamlDir, "g1.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", "out-link.gguf"));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);

  // Kills: a fix that treats a missing realpath target as an error or a
  // refusal instead of a catalog miss — the unchanged launch path runs.
  test("G2: a dangling symlink launches as before", async () => {
    seedReady("qwen-prod");
    symlinkSync(join(modelsDir, "missing-target.gguf"), join(modelsDir, "dangling.gguf"), "file");
    const yamlPath = join(yamlDir, "g2.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", "dangling.gguf"));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);

  // Kills: a fix that consults the realpath row before, or in place of, the
  // lexical candidates — the group-less row on the alias spelling decides
  // first, so the builtin row on the real spelling must not be reached.
  test("G3: a lexical row on the alias spelling wins over the realpath row", async () => {
    seedReady("qwen-prod");
    linkGlmFile();
    const catalogFile = useCustomCatalog([customRow("lexical-alias", FILE_ALIAS, "{}")]);
    const yamlPath = join(yamlDir, "g3.yaml");
    writeFileSync(yamlPath, buildModelHostYaml("    {}", FILE_ALIAS));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);

  // Kills: a fix that lets the realpath catalog fallback override the label —
  // the label decides membership first even when it names another group.
  test("G4: a residency-group label wins over the realpath catalog row", async () => {
    seedReady("qwen-prod");
    linkGlmDirectory();
    const yamlPath = join(yamlDir, "g4.yaml");
    writeFileSync(
      yamlPath,
      buildModelHostYaml("    llamactl.io/residency-group: other-group", DIR_ALIAS),
    );
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);
});
