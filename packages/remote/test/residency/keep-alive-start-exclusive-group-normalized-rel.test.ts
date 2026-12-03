// Part of #517 — RED tests pinning relative-spelling normalization in the
// agent-side keepAliveStart exclusive-group refusal. The hermetic harness is
// copied from keep-alive-start-exclusive-group-refusal.test.ts: temp dirs, a
// fake CLI entry that only writes a marker, a real seeded residency store,
// and env save/restore. Spellings that canonicalize inside the models root
// must hit the catalog row before the worker spawn; spellings that escape the
// root remain unmapped and fall through.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { router } from "../../src/router.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";

// The builtin z13 catalog rel (packages/core/src/catalog.ts), whose
// residencyGroup is z13-large-gpu.
const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;

const OCCUPIED_REFUSAL = `residency lifecycle refused ${GLM_REL} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by peer-qwen in state ready`;

const originalEnv = { ...process.env };
let root = "";
let storePath = "";
let marker = "";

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
    if (existsSync(marker)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return existsSync(marker);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "llamactl-keep-alive-start-group-"));
  const modelsDir = join(root, "models");
  const runtimeDir = join(root, "runtime");
  const binDir = join(root, "bin");
  const homeDir = join(root, "home");
  storePath = join(root, "residency", "operations.sqlite");
  marker = join(root, "keep-alive-worker.marker");
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const modelPath = join(modelsDir, GLM_REL);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, "");
  // keepAliveStart spawns `bun $LLAMACTL_HOME/packages/cli/src/bin.ts
  // keep-alive worker <target>` detached. The fake entry appends "ran" to
  // the marker (path baked in as a JSON string literal, no env var) and
  // exits, so readKeepAlivePid stays null and the procedure reports the
  // 2s supervisor timeout instead of a live pid.
  const entry = join(homeDir, "packages", "cli", "src", "bin.ts");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`,
  );
  Object.assign(process.env, {
    DEV_STORAGE: join(root, "dev"),
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMACTL_WORKLOADS_DIR: join(root, "workloads"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMA_CPP_MACHINE_PROFILE: "macbook-pro-48g",
    LLAMACTL_CONFIG: join(root, "config-missing"),
    LLAMACTL_NODE_NAME: "local",
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(root, "missing-custom-catalog.tsv"),
    LOCAL_AI_RECOMMENDATIONS_SOURCE: "off",
    LLAMACTL_HOME: homeDir,
  });
  Reflect.deleteProperty(process.env, "LOCAL_AI_SOURCE_MODEL");
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("#517 keepAliveStart exclusive-group normalized relative targets", () => {
  // Kills: no canonicalization in keepAliveStart — the leading-dot spelling
  // misses the catalog row at base, so the worker spawns beside the occupied
  // group and the procedure returns the 2s supervisor-timeout error.
  test("N1: a leading-dot relative spelling refuses before spawning the worker", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart(`./${GLM_REL}`);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  // Kills: canonicalization that collapses `.` segments but leaves repeated
  // separators in place, so this spelling still misses the catalog row.
  test("N2: a repeated-separator spelling refuses before spawning the worker", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart(GLM_REL.replace("/", "//"));
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  // Kills: lexical normalization that handles leading dots but not interior
  // `..` segments.
  test("N3: an interior dot-dot spelling refuses before spawning the worker", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart(
      "GLM-5.3-Flash-AJ-GGUF/x/../AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf",
    );
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  // Kills: normalization anchored at the process cwd instead of the models
  // root. The models dir basename is `models`, so this spelling resolves
  // back inside it.
  test("N4: a root-relative spelling that stays inside models refuses before spawning", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart(`../models/${GLM_REL}`);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  // Kills: canonicalizing for catalog lookup but failing to pass the
  // canonical rel into the profile-switch refusal id.
  test("N5: an in-flight profile switch refuses a leading-dot spelling naming the canonical rel", async () => {
    seedSwitchOp();
    const res = await keepAliveStart(`./${GLM_REL}`);
    expect(res.error ?? "").toContain(
      `residency lifecycle refused ${GLM_REL}: profile switch in flight on this node; retry after it settles`,
    );
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  // Kills: treating every `..` spelling as canonicalizable. This path leaves
  // the models root, so it must remain unmapped and spawn exactly as before.
  test("G1: a dot-dot spelling that escapes the models root remains unmapped", async () => {
    const escapedPath = join(root, "models", "..", "elsewhere", GLM_REL);
    mkdirSync(dirname(escapedPath), { recursive: true });
    writeFileSync(escapedPath, "");
    seedReady("peer-qwen");
    const res = await keepAliveStart(`../elsewhere/${GLM_REL}`);
    expect(res.error).toBe("supervisor did not register a PID within 2s");
    expect(await waitForMarker()).toBe(true);
  }, 20_000);

  // Kills: refusing or throwing on an uncatalogued relative spelling; a
  // target with no catalog row must fall through and spawn exactly as before.
  test("G2: a leading-dot uncatalogued spelling falls through and spawns", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart("./Uncatalogued-GGUF/x.gguf");
    expect(res.error).toBe("supervisor did not register a PID within 2s");
    expect(await waitForMarker()).toBe(true);
  }, 20_000);

  // Kills: passing the canonical candidate as `ignoreModel` instead of the
  // raw target — the worker records its row under the raw spelling, so the
  // exemption would miss and the supervisor would refuse its own row.
  test("G3: the target's own raw-spelling row does not refuse its restart", async () => {
    seedReady(`./${GLM_REL}`);
    const res = await keepAliveStart(`./${GLM_REL}`);
    expect(res.error).toBe("supervisor did not register a PID within 2s");
    expect(await waitForMarker()).toBe(true);
  }, 20_000);

  // Kills: regressing the canonical-rel gate while adding normalized-rel
  // handling.
  test("G4: the canonical rel still refuses the occupied group", async () => {
    seedReady("peer-qwen");
    const res = await keepAliveStart(GLM_REL);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);
});

function writeCustomCatalog(rows: readonly (readonly [string, string])[]): void {
  const catalogFile = join(root, "custom-catalog.tsv");
  writeFileSync(
    catalogFile,
    rows
      .map(
        ([id, rel]) =>
          `${id}\t${id}\tcustom\tcustom\tcustom\t${rel}\tlocal/${id}\tgguf\t{"residencyGroup":"${GROUP}"}\n`,
      )
      .join(""),
  );
  Object.assign(process.env, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
}

describe("#517 keepAliveStart raw-spelling custom-row fallback", () => {
  // Kills: dropping the raw fallback candidate after canonicalization. The
  // custom row is keyed on the non-canonical spelling, so only the raw
  // candidate hits and the refusal names that raw rel.
  test("F1: a custom row keyed on a non-canonical spelling refuses under the raw id", async () => {
    const rawRel = "./Raw-GGUF/raw-Q4_K_M.gguf";
    writeCustomCatalog([["raw-only", rawRel]]);
    const rawPath = join(root, "models", "Raw-GGUF", "raw-Q4_K_M.gguf");
    mkdirSync(dirname(rawPath), { recursive: true });
    writeFileSync(rawPath, "");
    seedReady("peer-qwen");
    const res = await keepAliveStart(rawRel);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(
      `keep-alive start: residency lifecycle refused ${rawRel} downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by peer-qwen in state ready`,
    );
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  // Kills: trying the raw spelling before the canonical rel. The custom row
  // keyed on `./<GLM_REL>` has no residencyGroup, so a raw-first lookup stops
  // on it, finds no group to gate and spawns the worker beside the occupied
  // group; canonical-first hits the grouped builtin row and refuses.
  test("F2: the canonical builtin row wins over an ungrouped custom row keyed on the raw spelling", async () => {
    const rawRel = `./${GLM_REL}`;
    const catalogFile = join(root, "custom-catalog.tsv");
    writeFileSync(
      catalogFile,
      `raw-glm\traw-glm\tcustom\tcustom\tcustom\t${rawRel}\tlocal/raw-glm\tgguf\n`,
    );
    Object.assign(process.env, { LOCAL_AI_CUSTOM_CATALOG_FILE: catalogFile });
    seedReady("peer-qwen");
    const res = await keepAliveStart(rawRel);
    expect(res.ok).toBe(false);
    expect(res.pid).toBeNull();
    expect(res.error).toBe(`keep-alive start: ${OCCUPIED_REFUSAL}`);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);
});
