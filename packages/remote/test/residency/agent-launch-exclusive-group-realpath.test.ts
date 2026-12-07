// Part of #517 — RED tests pinning realpath resolution in the agent bench
// and keep-alive exclusive-group gates. Directory and file symlinks inside the
// models root must resolve to the canonical catalog rel before the occupancy
// lookup, while realpath escapes and dangling links keep the launch fall-through.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { router } from "../../src/router.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const DIR_ALIAS = "glm-alias/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const FILE_ALIAS = "aliases/glm.gguf";
const ESCAPE_REENTER = "../outside-link/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const ESCAPE_ROW_REL = "../elsewhere/Out-GGUF/out.gguf";
const ESCAPE_LINK_REL = "escape-link/Out-GGUF/out.gguf";
const GROUPED_META = `{"residencyGroup":"${GROUP}"}`;

function occupied(id: string): string {
  return `residency lifecycle refused ${id} downloaded -> loading: ExclusiveGroupOccupied: exclusive group ${GROUP} is held by peer-qwen in state ready`;
}

const OCCUPIED = occupied(GLM_REL);
const SWITCH = `residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`;

const originalEnv = { ...process.env };
let root = "";
let realModels = "";
let models = "";
let storePath = "";
let benchMarker = "";
let mtmdMarker = "";
let keepAliveMarker = "";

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

// Same real-store seeding rule as the residency suites: claim under the
// apply-profile owner and walk legal edges, group on the loading hop only.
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

function writeMarkerBin(binDir: string, name: string, marker: string): void {
  const binPath = join(binDir, name);
  writeFileSync(binPath, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`);
  chmodSync(binPath, 0o755);
}

// benchPresetRun/benchVisionRun are subscriptions: drain the stream and keep
// the terminal rejection — the refusal post-fix, the bench error at base —
// as the assertion target. Progress events carry no assertion weight.
async function drain<T>(stream: AsyncIterable<T>): Promise<{
  error: Error | null;
  events: T[];
}> {
  const events: T[] = [];
  try {
    for await (const event of stream) {
      events.push(event);
    }
    return { error: null, events };
  } catch (err) {
    return { error: err instanceof Error ? err : new Error(String(err)), events };
  }
}

function presetRun(
  target: string,
): ReturnType<ReturnType<typeof router.createCaller>["benchPresetRun"]> {
  return router.createCaller({}).benchPresetRun({ target });
}

function visionRun(
  target: string,
): ReturnType<ReturnType<typeof router.createCaller>["benchVisionRun"]> {
  return router.createCaller({}).benchVisionRun({ target });
}

function keepAliveStart(
  target: string,
): ReturnType<ReturnType<typeof router.createCaller>["keepAliveStart"]> {
  return router.createCaller({}).keepAliveStart({ target });
}

// The detached child never registers a pid, so the procedure's 2s poll
// always returns the supervisor-timeout error; the marker proves the
// spawn actually happened on the fall-through paths.
async function waitForMarker(timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(keepAliveMarker)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return existsSync(keepAliveMarker);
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
  writeFileSync(join(outDir, "out.gguf"), "");
  symlinkSync(join(root, "elsewhere"), join(realModels, "escape-link"));
  expect(relative(realpathSync(models), realpathSync(join(realModels, ESCAPE_LINK_REL)))).toBe(
    ESCAPE_ROW_REL,
  );
  writeCustomCatalog([["escape-row", ESCAPE_ROW_REL, GROUPED_META]]);
  seedReady("peer-qwen");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-agent-launch-realpath-"));
  realModels = join(root, "realModels");
  models = join(root, "models");
  const runtimeDir = join(root, "runtime");
  const binDir = join(root, "bin");
  const homeDir = join(root, "home");
  storePath = join(root, "residency", "operations.sqlite");
  benchMarker = join(root, "llama-bench.marker");
  mtmdMarker = join(root, "llama-mtmd-cli.marker");
  keepAliveMarker = join(root, "keep-alive-worker.marker");
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const modelPath = join(realModels, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  // The mmproj sibling lets benchVision reach the spawn at base. Through the
  // directory alias the same sibling remains visible beside the aliased file.
  writeFileSync(join(dirname(modelPath), "mmproj-GLM-5.3-Flash-AJ.gguf"), "");
  symlinkSync(realModels, models);
  symlinkSync(join(realModels, "GLM-5.3-Flash-AJ-GGUF"), join(realModels, "glm-alias"));
  mkdirSync(join(realModels, "aliases"), { recursive: true });
  symlinkSync(join(realModels, GLM_REL), join(realModels, "aliases", "glm.gguf"));
  symlinkSync(join(realModels, "GLM-5.3-Flash-AJ-GGUF"), join(root, "outside-link"));
  writeMarkerBin(binDir, "llama-bench", benchMarker);
  writeMarkerBin(binDir, "llama-mtmd-cli", mtmdMarker);
  // keepAliveStart spawns `bun $LLAMACTL_HOME/packages/cli/src/bin.ts
  // keep-alive worker <target>` detached. The fake entry appends "ran" to
  // the marker and exits, so readKeepAlivePid stays null and the procedure
  // reports the 2s supervisor timeout instead of a live pid.
  const entry = join(homeDir, "packages", "cli", "src", "bin.ts");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(keepAliveMarker)}, "ran\\n");\n`,
  );
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_MODELS: models,
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_NODE_NAME: "local",
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "missing-custom-catalog.tsv"),
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
    LLAMACTL_HOME: homeDir,
  });
  for (const key of [
    "LOCAL_AI_SOURCE_MODEL",
    "LOCAL_AI_BENCH_IMAGE",
    "LLAMA_CPP_AUTO_TUNE_ON_PULL",
    "LLAMA_CPP_AUTO_BENCH_VISION",
  ]) {
    Reflect.deleteProperty(process.env, key);
  }
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("#517 agent launch exclusive-group realpath targets", () => {
  // Kills: treating the lexical spelling as canonical when a directory alias
  // realpaths to the builtin row — at base DIR_ALIAS misses the catalog,
  // llama-bench spawns, and the stream rejects with the bench failure.
  test("R1: benchPresetRun refuses a directory-alias spelling before spawning llama-bench", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun(DIR_ALIAS));
    expect(error?.message ?? "").toContain(OCCUPIED);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: realpathing only the text bench launch — the vision gate misses the
  // same directory alias at base and llama-mtmd-cli spawns beside the peer.
  test("R2: benchVisionRun refuses a directory-alias spelling before spawning llama-mtmd-cli", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(await visionRun(DIR_ALIAS));
    expect(error?.message ?? "").toContain(OCCUPIED);
    expect(existsSync(mtmdMarker)).toBe(false);
  }, 20_000);

  // Kills: resolving directory symlinks but not a symlinked model file — at
  // base the file-alias spelling has no catalog row and llama-bench spawns.
  test("R3: benchPresetRun refuses a file-alias spelling before spawning llama-bench", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun(FILE_ALIAS));
    expect(error?.message ?? "").toContain(OCCUPIED);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: stopping at the lexical escape guard without realpathing the
  // existing target — this spelling leaves `models` lexically but re-enters
  // the real models tree through the outside symlink.
  test("R4: benchPresetRun refuses a lexical escape that realpaths back into models", async () => {
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun(ESCAPE_REENTER));
    expect(error?.message ?? "").toContain(OCCUPIED);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: canonicalizing for the catalog lookup but not feeding the realpath
  // rel into the profile-switch refusal — the switch refusal must name the
  // canonical builtin rel even when the target spelling was an alias.
  test("R5: an in-flight profile switch refuses a directory-alias spelling", async () => {
    seedSwitchOp();
    const { error } = await drain(await presetRun(DIR_ALIAS));
    expect(error?.message ?? "").toContain(SWITCH);
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: leaving the keep-alive gate lexical only — the directory alias
  // misses the builtin row at base and the supervisor spawns beside the peer.
  test("R6: keepAliveStart refuses a directory-alias spelling before spawning the worker", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart(DIR_ALIAS);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED}`);
    expect(await waitForMarker(1_000)).toBe(false);
  }, 20_000);

  // Kills: resolving directory aliases in keepAliveStart but not file aliases.
  test("R7: keepAliveStart refuses a file-alias spelling before spawning the worker", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart(FILE_ALIAS);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED}`);
    expect(await waitForMarker(1_000)).toBe(false);
  }, 20_000);

  // Kills: refusing only spellings that stay inside the lexical models root —
  // this one escapes lexically but its realpath is the grouped builtin file.
  test("R8: keepAliveStart refuses a lexical escape that realpaths back into models", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart(ESCAPE_REENTER);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED}`);
    expect(await waitForMarker(1_000)).toBe(false);
  }, 20_000);

  // Kills: a dead positive-control fixture — the escaping custom row must be
  // live and match its own raw spelling, so the alias cases prove the escape
  // guard rather than a missing row.
  test("G1a: a custom row keyed on an escaping realpath matches that exact spelling", async () => {
    seedEscapeFixture();
    const { error } = await drain(await presetRun(ESCAPE_ROW_REL));
    expect(error?.message ?? "").toContain(occupied(ESCAPE_ROW_REL));
    expect(existsSync(benchMarker)).toBe(false);
  }, 20_000);

  // Kills: dropping the realpath escape guard — without it the symlinked
  // spelling canonicalizes to the escaping custom row and is refused.
  test("G1b: a symlink that realpaths outside the models root remains unmapped in benchPresetRun", async () => {
    seedEscapeFixture();
    const { error } = await drain(await presetRun(ESCAPE_LINK_REL));
    expect(error?.message ?? "").not.toContain("residency lifecycle refused");
    expect(existsSync(benchMarker)).toBe(true);
  }, 20_000);

  // Kills: dropping the same escape guard in keepAliveStart — the worker must
  // fall through because neither the raw spelling nor a safe in-root rel has a
  // grouped catalog row.
  test("G1c: a symlink that realpaths outside the models root remains unmapped in keepAliveStart", async () => {
    seedEscapeFixture();
    const res = await keepAliveStart(ESCAPE_LINK_REL);
    expect(res.error).toBe("supervisor did not register a PID within 2s");
    expect(await waitForMarker()).toBe(true);
  }, 20_000);

  // Kills: throwing out of the keep-alive gate when realpathSync rejects a
  // dangling symlink instead of falling back to the existing lexical behavior.
  test("G2a: a dangling keep-alive symlink falls through and spawns", async () => {
    symlinkSync(join(root, "missing.gguf"), join(realModels, "dangling.gguf"));
    seedReady("peer-qwen");
    const res = await keepAliveStart("dangling.gguf");
    expect(res.error ?? "").not.toContain("residency lifecycle refused");
    expect(await waitForMarker()).toBe(true);
  }, 20_000);

  // Kills: throwing out of the bench gate on the same dangling symlink; the
  // launch outcome may be a missing-file bench error, but never a residency
  // refusal for an uncatalogued dangling rel.
  test("G2b: a dangling bench symlink does not produce a residency refusal", async () => {
    symlinkSync(join(root, "missing.gguf"), join(realModels, "dangling.gguf"));
    seedReady("peer-qwen");
    const { error } = await drain(await presetRun("dangling.gguf"));
    expect(error?.message ?? "").not.toContain("residency lifecycle refused");
  }, 20_000);

  // Kills: a dead lexical-row control — the grouped custom row keyed on the
  // alias spelling must be live and win lexically before any realpath rel.
  test("G3a: a grouped custom row keyed on the alias spelling refuses under that spelling", async () => {
    writeCustomCatalog([["alias-grouped", DIR_ALIAS, GROUPED_META]]);
    seedReady("peer-qwen");
    const res = await keepAliveStart(DIR_ALIAS);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${occupied(DIR_ALIAS)}`);
  }, 20_000);

  // Kills: consulting the realpath-derived builtin row before or regardless of
  // a lexical catalog hit — the ungrouped alias row must end the lookup and
  // both launch paths must fall through.
  test("G3b: an ungrouped custom row keyed on the alias spelling beats the realpath builtin row", async () => {
    writeCustomCatalog([["alias-free", DIR_ALIAS, "{}"]]);
    seedReady("peer-qwen");
    const res = await keepAliveStart(DIR_ALIAS);
    expect(res.error ?? "").not.toContain("residency lifecycle refused");
    expect(await waitForMarker()).toBe(true);
    const { error } = await drain(await presetRun(DIR_ALIAS));
    expect(error?.message ?? "").not.toContain("residency lifecycle refused");
    expect(existsSync(benchMarker)).toBe(true);
  }, 20_000);

  // Kills: dropping `ignoreModel: target` on the realpath branch — the row the
  // worker owns is recorded under the alias target and must not refuse its own
  // restart merely because the catalog id canonicalizes to the builtin rel.
  test("G4: the target's own alias-spelling row does not refuse its restart", async () => {
    seedReady(DIR_ALIAS);
    const res = await keepAliveStart(DIR_ALIAS);
    expect(res.error).toBe("supervisor did not register a PID within 2s");
    expect(await waitForMarker()).toBe(true);
  }, 20_000);
});
