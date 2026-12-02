// Part of #517 — RED tests pinning the per-attempt exclusive-group refusal in
// `llamactl admit measure`. At the pinned base runAdmitMeasure checks the
// group only once before the retry loop, so a peer that copies an occupied
// store into place during the first sandbox attempt is never seen: all three
// retries spawn the marker binary, stderr carries three "process exited
// before health check passed" lines, and no refusal appears. Post-fix the
// gate is re-evaluated before each launch: the peer race refuses the second
// launch — one marker line, one health-exit line, the ExclusiveGroupOccupied
// refusal, and no measured-memory cache. The CLI runs as a real subprocess
// without --port so maxAttempts=3, under a 25s spawnSync timeout and a 30s
// test timeout, with r.error asserted so a spawn timeout surfaces as an
// assertion failure.
import type { ResidencyState } from "@llamactl/core/residency/lifecycle";
import type { SpawnSyncReturns } from "node:child_process";

import * as remote from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RESIDENCY_APPLY_PROFILE_FENCE_OWNER } from "../../remote/src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../remote/src/residency/store.js";
import { runAdmitMeasure } from "../src/commands/admit-measure.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";

const BIN = join(import.meta.dir, "../src/bin.ts");
const GROUP = "z13-large-gpu";
const NOW = 1_000_000_000;
const EXIT_BEFORE_HEALTH = "admit measure: process exited before health check passed";
const REFUSAL =
  "admit measure: residency lifecycle refused test-measure-workload downloaded -> loading: ExclusiveGroupOccupied: exclusive group z13-large-gpu is held by qwen-prod in state ready";

let tmp = "";
let storeDir = "";
let storePath = "";
let occupiedStorePath = "";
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
  const store = openResidencyOperationStore({ path: occupiedStorePath });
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

function buildWorkloadYaml(): string {
  return [
    "apiVersion: llamactl/v1",
    "kind: ModelRun",
    "metadata:",
    "  name: test-measure-workload",
    "  labels:",
    "    llamactl.io/residency-group: z13-large-gpu",
    "spec:",
    "  node: local",
    "  enabled: true",
    `  binary: "${binaryPath}"`,
    "  timeoutSeconds: 1",
    "  resources:",
    "    expectedMemoryGiB: 2",
    "  target:",
    "    kind: rel",
    "    value: test/fake-model.gguf",
    "  extraArgs: []",
    "  restartPolicy: Always",
  ].join("\n");
}

function runMeasure(yamlPath: string): SpawnSyncReturns<string> {
  return spawnSync("bun", [BIN, "admit", "measure", yamlPath], {
    encoding: "utf8",
    env: {
      ...process.env,
      LLAMACTL_RESIDENCY_STORE: storePath,
      LLAMACTL_MEASURED_MEMORY_PATH: cachePath,
      LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "missing-custom-catalog.tsv"),
      LLAMA_CPP_MODELS: modelsDir,
    },
    timeout: 25_000,
  });
}

function writeBinary(contents: string): void {
  writeFileSync(binaryPath, contents);
  chmodSync(binaryPath, 0o755);
}

function writeManifest(): string {
  const yamlPath = join(yamlDir, "workload.yaml");
  writeFileSync(yamlPath, buildWorkloadYaml());
  return yamlPath;
}

function markerLines(): string[] {
  return readFileSync(markerPath, "utf8").trim().split("\n");
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-admit-measure-retry-exclusive-"));
  storeDir = join(tmp, "residency");
  storePath = join(storeDir, "operations.sqlite");
  occupiedStorePath = join(tmp, "occupied.sqlite");
  cachePath = join(tmp, "measured-memory.json");
  modelsDir = join(tmp, "models");
  markerPath = join(tmp, "marker");
  yamlDir = join(tmp, "yaml");
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(yamlDir, { recursive: true });
  binaryPath = join(tmp, "fake-binary.sh");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("#517 admit measure retry exclusive-group refusal", () => {
  // Kills: a gate evaluated only once before the retry loop. The first spawn
  // simulates a peer taking z13-large-gpu by copying its occupied store into
  // the gated path; the second attempt must refuse before respawning.
  test("R1: a peer taking the group during the first attempt refuses the next retry", () => {
    seedReady("qwen-prod");
    writeBinary(
      [
        "#!/bin/sh",
        `echo ran >> "${markerPath}"`,
        'if [ ! -f "$LLAMACTL_RESIDENCY_STORE" ]; then',
        `  cp "${occupiedStorePath}" "$LLAMACTL_RESIDENCY_STORE"`,
        `  [ -f "${occupiedStorePath}-wal" ] && cp "${occupiedStorePath}-wal" "$LLAMACTL_RESIDENCY_STORE-wal"`,
        "fi",
        "exit 1",
        "",
      ].join("\n"),
    );
    const r = runMeasure(writeManifest());
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(markerLines()).toEqual(["ran"]);
    expect(countOccurrences(r.stderr, EXIT_BEFORE_HEALTH)).toBe(1);
    expect(r.stderr).toContain(REFUSAL);
    // the refusal ends the run: it is printed once, not once per remaining
    // attempt
    expect(countOccurrences(r.stderr, REFUSAL)).toBe(1);
    expect(existsSync(cachePath)).toBe(false);
  }, 30_000);

  // Kills: a refusal branch that `continue`s to the next attempt. The run is
  // in-process so the group can be released deterministically right after the
  // first refusal: the real gate reads the occupied store, then the store is
  // removed before the gate returns. A run that kept retrying would see a free
  // group and spawn the marker binary; the refusal must end the run with no
  // spawn at all.
  test("R2: a group freed right after the first refusal is never retried", async () => {
    seedReady("qwen-prod");
    rmSync(storePath, { force: true });
    writeFileSync(storePath, readFileSync(occupiedStorePath));
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(`${occupiedStorePath}${suffix}`)) {
        writeFileSync(`${storePath}${suffix}`, readFileSync(`${occupiedStorePath}${suffix}`));
      }
    }
    writeBinary(`#!/bin/sh\necho ran >> "${markerPath}"\nexit 1\n`);
    const yamlPath = writeManifest();

    const realGate = remote.exclusiveGroupLaunchRefusal;
    const gateResults: (string | null)[] = [];
    const gate = spyOn(remote, "exclusiveGroupLaunchRefusal").mockImplementation((opts) => {
      const result = realGate(opts);
      gateResults.push(result);
      if (result !== null) {
        // the peer releases the group immediately after the refusal
        for (const suffix of ["", "-wal", "-shm"]) {
          rmSync(`${storePath}${suffix}`, { force: true });
        }
      }
      return result;
    });
    const errors: string[] = [];
    const consoleError = spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errors.push(parts.map(String).join(" "));
    });
    const envKeys = [
      "LLAMACTL_RESIDENCY_STORE",
      "LLAMACTL_MEASURED_MEMORY_PATH",
      "LOCAL_AI_CUSTOM_CATALOG_FILE",
      "LLAMA_CPP_MODELS",
    ] as const;
    const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
    process.env["LLAMACTL_RESIDENCY_STORE"] = storePath;
    process.env["LLAMACTL_MEASURED_MEMORY_PATH"] = cachePath;
    process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmp, "missing-custom-catalog.tsv");
    process.env["LLAMA_CPP_MODELS"] = modelsDir;
    let code: number;
    try {
      code = await runAdmitMeasure([yamlPath]);
    } finally {
      gate.mockRestore();
      consoleError.mockRestore();
      for (const [key, value] of savedEnv) {
        if (value === undefined) {
          Reflect.deleteProperty(process.env, key);
        } else {
          process.env[key] = value;
        }
      }
    }

    expect(code).toBe(1);
    expect(gateResults).toEqual([REFUSAL.slice("admit measure: ".length)]);
    expect(errors).toEqual([REFUSAL]);
    // spawn counter: the marker binary never ran
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(storePath)).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  }, 30_000);

  // Regression guard: with no peer occupancy appearing, the retry policy is
  // unchanged — all three attempts run before the CLI gives up.
  test("G1: an always-failing sandbox still runs all three attempts", () => {
    writeBinary(`#!/bin/sh\necho ran >> "${markerPath}"\nexit 1\n`);
    const r = runMeasure(writeManifest());
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(1);
    expect(markerLines()).toEqual(["ran", "ran", "ran"]);
    expect(countOccurrences(r.stderr, EXIT_BEFORE_HEALTH)).toBe(3);
    expect(r.stderr).not.toContain("residency lifecycle refused");
  }, 30_000);
});
