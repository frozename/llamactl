// Part of #518
import type { Config } from "@llamactl/core/config/schema";

import { qualificationOverrides } from "@llamactl/core";
import { saveConfig } from "@llamactl/core/config/kubeconfig";
import { benchHistoryFields } from "@llamactl/core/schemas";
import { embersynth } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runEmbersynth } from "../src/commands/embersynth.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const DEGRADED_REL = "deg.gguf";
const HEALTHY_REL = "ok.gguf";
const UPDATED_AT = "2026-04-01T00:00:00Z";
const DEGRADED_OUTPUT_LINE = `  qualification=degraded: node agent-gpu1 serves ${DEGRADED_REL} at priority 9\n`;

let tmpDir = "";
let savedEnv: NodeJS.ProcessEnv = {};

const kubeconfigPath = (): string => join(tmpDir, "kubeconfig");
const runtimeDir = (): string => join(tmpDir, "runtime");
const benchHistoryPath = (): string => join(runtimeDir(), "llama-bench-history.tsv");
const overridesPath = (): string => join(tmpDir, "overrides.tsv");
const configPath = (): string => join(tmpDir, "embersynth.yaml");

beforeEach(() => {
  savedEnv = { ...process.env };
  tmpDir = mkdtempSync(join(tmpdir(), "llamactl-cli-embersynth-sync-degraded-"));
  process.env["DEV_STORAGE"] = tmpDir;
  process.env["LLAMACTL_CONFIG"] = kubeconfigPath();
  process.env["LLAMACTL_SIRIUS_PROVIDERS"] = join(tmpDir, "sirius-providers.yaml");
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir();
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmpDir, "absent-catalog.tsv");
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = overridesPath();
  process.env["LLAMACTL_EMBERSYNTH_CONFIG"] = configPath();
  writeKubeconfig();
  writeBenchRows([
    { machine: "gpu1", rel: DEGRADED_REL, genTs: "90" },
    { machine: "gpu2", rel: HEALTHY_REL, genTs: "40" },
  ]);
});

afterEach(() => {
  for (const key of Object.keys(process.env)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, savedEnv);
  rmSync(tmpDir, { recursive: true, force: true });
});

function cfgWith(): Config {
  return {
    apiVersion: "llamactl/v1",
    kind: "Config",
    currentContext: "default",
    contexts: [{ name: "default", cluster: "home", user: "me", defaultNode: "local" }],
    clusters: [
      {
        name: "home",
        nodes: [
          { name: "gpu1", endpoint: "https://gpu1.lan:7843" },
          { name: "gpu2", endpoint: "https://gpu2.lan:7843" },
        ],
      },
    ],
    users: [{ name: "me", token: "agent-bearer" }],
  };
}

function writeKubeconfig(): void {
  saveConfig(cfgWith(), kubeconfigPath());
}

function benchRow(seed: { machine: string; rel: string; genTs: string }): string {
  return [
    UPDATED_AT,
    seed.machine,
    seed.rel,
    "text",
    "8192",
    "b1",
    "p",
    seed.genTs,
    "100",
    "",
  ].join("\t");
}

function writeBenchRows(rows: readonly { machine: string; rel: string; genTs: string }[]): void {
  mkdirSync(runtimeDir(), { recursive: true });
  const body = [benchHistoryFields.join("\t"), ...rows.map(benchRow)].join("\n");
  writeFileSync(benchHistoryPath(), `${body}\n`, "utf8");
}

function stageDegradedRel(
  action: "pin" | "applied",
  stage: "candidate" | "validated" | "degraded" = "degraded",
  file = overridesPath(),
): void {
  qualificationOverrides.writeQualificationOverride(
    file,
    {
      rel: DEGRADED_REL,
      action,
      stage,
      author: "ops",
      reason: "#518 cli sync fixture",
    },
    UPDATED_AT,
  );
}

async function runSyncAt(path: string): Promise<{
  result: number;
  stdout: string;
  stderr: string;
}> {
  return await captureProcessStreams(() => runEmbersynth(["sync", "--path", path]));
}

async function runInitAt(path: string): Promise<{
  result: number;
  stdout: string;
  stderr: string;
}> {
  return await captureProcessStreams(() => runEmbersynth(["init", "--path", path]));
}

function expectedSyncStdout(path: string, suffix = ""): string {
  return `synced ${path}\n  nodes: 2\n  profiles: 5 (preserved)\n${suffix}`;
}

describe("llamactl embersynth sync degraded-node output", () => {
  test("R1: sync names the node whose modelId fell back to a pinned degraded rel", async () => {
    stageDegradedRel("pin");
    const path = configPath();

    const { result, stdout, stderr } = await runSyncAt(path);

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(expectedSyncStdout(path, DEGRADED_OUTPUT_LINE));
    expect(stdout).not.toContain("agent-gpu2");
  });

  test("R2: sync names the fallback node for an applied degraded row", async () => {
    stageDegradedRel("applied", "degraded");
    const path = configPath();

    const { result, stdout, stderr } = await runSyncAt(path);

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(expectedSyncStdout(path, DEGRADED_OUTPUT_LINE));
    expect(stdout).not.toContain("agent-gpu2");
  });

  test("R3: init appends the degraded-node line after the start hint", async () => {
    stageDegradedRel("pin");
    const path = join(tmpDir, "fresh-embersynth.yaml");

    const { result, stdout, stderr } = await runInitAt(path);

    expect(result).toBe(0);
    expect(stderr).toBe("");
    const startHint = `  start embersynth with \`--config ${path}\`.\n`;
    expect(stdout.endsWith(startHint + DEGRADED_OUTPUT_LINE)).toBe(true);
  });

  test("R4: sync reads a degraded pin from the runtime-dir default overrides file", async () => {
    Reflect.deleteProperty(process.env, "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE");
    stageDegradedRel("pin", "degraded", join(runtimeDir(), "qualification-overrides.tsv"));
    const path = configPath();

    const { result, stdout, stderr } = await runSyncAt(path);

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(expectedSyncStdout(path, DEGRADED_OUTPUT_LINE));
  });

  test("G1: no overrides keeps the sync output unchanged", async () => {
    const path = configPath();

    const { result, stdout, stderr } = await runSyncAt(path);

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(expectedSyncStdout(path));
  });

  test("G2: a healthy bench row winning the modelId prints no qualification line", async () => {
    writeBenchRows([
      { machine: "gpu1", rel: DEGRADED_REL, genTs: "90" },
      { machine: "gpu1", rel: HEALTHY_REL, genTs: "40" },
      { machine: "gpu2", rel: HEALTHY_REL, genTs: "35" },
    ]);
    stageDegradedRel("pin");

    const { result, stdout, stderr } = await runSyncAt(configPath());

    expect(result).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).not.toContain("qualification=");
  });

  test("G3: validated and candidate pins print no qualification line", async () => {
    for (const stage of ["validated", "candidate"] as const) {
      stageDegradedRel("pin", stage);

      const { result, stdout, stderr } = await runSyncAt(configPath());

      expect(result).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).not.toContain("qualification=");
    }
  });

  test("G4: the output line never changes the generated YAML or the exit code", async () => {
    stageDegradedRel("pin");
    const pathA = configPath();

    const { result } = await runSyncAt(pathA);

    const pathB = join(tmpDir, "generated-b.yaml");
    embersynth.saveEmbersynthConfig(embersynth.generateEmbersynthConfig({ existing: null }), pathB);
    expect(readFileSync(pathA, "utf8")).toBe(readFileSync(pathB, "utf8"));
    const written = embersynth.loadEmbersynthConfig(pathA);
    const gpu1 = written?.nodes.find((node) => node.id === "agent-gpu1");
    expect(gpu1?.modelId).toBe(DEGRADED_REL);
    expect(gpu1?.priority).toBe(9);
    expect(result).toBe(0);
  });
});
