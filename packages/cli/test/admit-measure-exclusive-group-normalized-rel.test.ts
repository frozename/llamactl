// Part of #517 — RED tests pinning relative-spelling normalization in
// `llamactl admit measure`'s pre-spawn exclusive-group refusal. At the
// pinned base resolveResidencyGroup looks up the raw target spelling, so
// `./`, doubled separators, and in-root dot-dots miss the catalog row and
// the marker binary runs. Post-fix the spelling resolves under the models
// root before the catalog lookup; spellings escaping that root stay
// unmapped. The hermetic subprocess harness is copied from
// admit-measure-exclusive-group.test.ts.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";
import type { SpawnSyncReturns } from "node:child_process";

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
// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const REFUSAL =
  "admit measure: residency lifecycle refused test-measure-workload downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready";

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

function buildWorkloadYaml(labelsYaml: string, modelRel: string): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelRun",
    "metadata:",
    "  name: test-measure-workload",
    "  labels:",
    labelsYaml,
    "spec:",
    "  node: local",
    "  enabled: true",
    `  binary: "${binaryPath}"`,
    "  timeoutSeconds: 1",
    "  resources:",
    "    expectedMemoryGiB: 2",
    "  target:",
    "    kind: rel",
    `    value: ${modelRel}`,
    "  extraArgs: []",
    "  restartPolicy: Always",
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

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-admit-measure-exclusive-"));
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

describe("#517 admit measure normalized-rel exclusive-group refusal", () => {
  // Kills: catalog lookup keyed on the literal spelling — a leading `./`
  // misses the builtin row, the guard never fires, and the marker binary runs.
  test("N1: a leading-dot-slash spelling refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "n1.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", `./${GLM_REL}`));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: normalization that strips `./` but preserves duplicate interior
  // separators — the spelling still misses the builtin row.
  test("N2: a doubled-separator spelling refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "n2.yaml");
    writeFileSync(
      yamlPath,
      buildWorkloadYaml(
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

  // Kills: normalization that collapses separators but not interior `..`
  // segments — this spelling still names the same file under the models root.
  test("N3: an interior dot-dot spelling refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "n3.yaml");
    writeFileSync(
      yamlPath,
      buildWorkloadYaml(
        "    {}",
        "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/../AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf",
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

  // Kills: normalization rooted at the process cwd instead of the models
  // root — `../models/<rel>` resolves back inside the models root.
  test("N4: a models-root-relative parent spelling refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "n4.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", `../models/${GLM_REL}`));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Kills: returning before the profile-switch check when the literal
  // spelling has no catalog row — normalization must expose the catalog
  // group before the store snapshot is read.
  test("N5: a leading-dot-slash spelling refuses while a profile switch is in flight", async () => {
    seedSwitchOp();
    const yamlPath = join(yamlDir, "n5.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", `./${GLM_REL}`));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "admit measure: residency lifecycle refused test-measure-workload: profile switch in flight on this node; retry after it settles",
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Guard: a spelling that escapes the models root is not a catalog rel,
  // even when normalization is added, so the launch path is unchanged.
  test("G1: a spelling escaping the models root stays unmapped", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "g1.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", `../elsewhere/${GLM_REL}`));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);

  // Guard: normalization must not invent a catalog row for an uncatalogued
  // gguf; it has no residency group and launches exactly as before.
  test("G2: an uncatalogued leading-dot-slash gguf still launches", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "g2.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", "./test/fake-model.gguf"));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);

  // Guard: the canonical spelling's occupied-group refusal is unchanged.
  test("G3: the canonical rel still refuses before any spawn", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "g3.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", GLM_REL));
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);

  // Guard: a residency-group label wins over the catalog fallback even when
  // it names an undeclared group, so no exclusive-group refusal fires.
  test("G4: an undeclared residency-group label still wins over the catalog row", async () => {
    seedReady("qwen-prod");
    const yamlPath = join(yamlDir, "g4.yaml");
    writeFileSync(
      yamlPath,
      buildWorkloadYaml("    llamactl.io/residency-group: other-group", `./${GLM_REL}`),
    );
    const port = await freePort();
    const r = runMeasure(yamlPath, port);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);

  // Guard: normalization tries the canonical candidate first but keeps the
  // raw-spelling fallback, so a custom row keyed on `./...` still matches.
  test("F1: a custom catalog row keyed on the raw spelling still refuses", async () => {
    seedReady("qwen-prod");
    const catalogFile = join(tmp, "custom-catalog.tsv");
    writeFileSync(
      catalogFile,
      'raw-only\traw-only\tcustom\tcustom\tcustom\t./custom/raw-only.gguf\tlocal/raw-only\tgguf\t{"residencyGroup":"z13-large-gpu"}\n',
    );
    const yamlPath = join(yamlDir, "f1.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", "./custom/raw-only.gguf"));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 20_000);
  // Guard: an escaping spelling stays unmapped even when a custom row is
  // keyed on its canonical escaping form. Kills a gate that drops the
  // `../` escape check and looks up `../escape/raw.gguf`, which would
  // match the row and refuse instead of launching.
  test("G5: a non-canonical escaping spelling skips a row keyed on its canonical form", async () => {
    seedReady("qwen-prod");
    const catalogFile = join(tmp, "custom-catalog.tsv");
    writeFileSync(
      catalogFile,
      'escape-raw\tescape-raw\tcustom\tcustom\tcustom\t../escape/raw.gguf\tlocal/escape-raw\tgguf\t{"residencyGroup":"z13-large-gpu"}\n',
    );
    const yamlPath = join(yamlDir, "g5.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", "./../escape/raw.gguf"));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);

  // Guard: a spelling resolving to the models root's parent canonicalizes
  // to a bare `..`, which the escape check must reject. Kills a gate that
  // only tests the `../` prefix and looks up a row keyed on `..`.
  test("G6: a parent-of-root spelling skips a row keyed on a bare dot-dot", async () => {
    seedReady("qwen-prod");
    const catalogFile = join(tmp, "custom-catalog.tsv");
    writeFileSync(
      catalogFile,
      'dotdot\tdotdot\tcustom\tcustom\tcustom\t..\tlocal/dotdot\tgguf\t{"residencyGroup":"z13-large-gpu"}\n',
    );
    const yamlPath = join(yamlDir, "g6.yaml");
    writeFileSync(yamlPath, buildWorkloadYaml("    {}", "./.."));
    const port = await freePort();
    const r = runMeasure(yamlPath, port, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("ExclusiveGroupOccupied");
    expect(existsSync(markerPath)).toBe(true);
  }, 20_000);
});
