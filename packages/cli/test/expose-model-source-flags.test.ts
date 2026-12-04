// Part of #517
// RED tests pinning `llamactl expose` refusal of llama-server model-source
// flags inside --extra-args. At the pinned base the fake applyOne is called
// with those args unchanged; every RED case therefore fails first on the
// applyOne recorder, never on an import, type or exit-code assertion alone.
import type { workloadApply, workloadStore } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runExpose } from "../src/commands/expose.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

interface ExposeDeps {
  applyOne?: typeof workloadApply.applyOne;
  saveWorkload?: typeof workloadStore.saveWorkload;
  getNodeClientByName?: (nodeName: string) => unknown;
  listNodeRuns?: () => readonly unknown[];
}

type RunExposeWithDeps = (args: string[], deps?: ExposeDeps) => Promise<number>;
const runExposeWithDeps = runExpose as unknown as RunExposeWithDeps;

const GLM_REL = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const MODEL_SOURCE_FLAGS = [
  "-m",
  "--model",
  "-mu",
  "--model-url",
  "-hf",
  "-hfr",
  "--hf-repo",
  "-dr",
  "--docker-repo",
];

type ApplyOneManifest = Parameters<typeof workloadApply.applyOne>[0];
type SavedWorkload = Parameters<typeof workloadStore.saveWorkload>[0];

let tmp = "";
let stdoutText = "";
let stderrText = "";
let applyOneCalls: ApplyOneManifest[] = [];
let saveWorkloadCalls: SavedWorkload[] = [];

const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);
const originalConfigEnv = process.env["LLAMACTL_CONFIG"];
const originalWorkloadsEnv = process.env["LLAMACTL_WORKLOADS_DIR"];
const originalRuntimeDirEnv = process.env["LOCAL_AI_RUNTIME_DIR"];
const originalQualificationOverridesEnv = process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"];
const originalCustomCatalogEnv = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-expose-517-"));
  stdoutText = "";
  stderrText = "";
  applyOneCalls = [];
  saveWorkloadCalls = [];
  process.stdout.write = (chunk: string | Uint8Array): true => {
    stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.stderr.write = (chunk: string | Uint8Array): true => {
    stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.env["LLAMACTL_CONFIG"] = join(tmp, "kubeconfig");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = tmp;
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = join(tmp, "qualification-overrides.tsv");
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmp, "curated-models.tsv");
});

afterEach(() => {
  process.stdout.write = originalStdoutWrite;
  process.stderr.write = originalStderrWrite;
  restoreEnv("LLAMACTL_CONFIG", originalConfigEnv);
  restoreEnv("LLAMACTL_WORKLOADS_DIR", originalWorkloadsEnv);
  restoreEnv("LOCAL_AI_RUNTIME_DIR", originalRuntimeDirEnv);
  restoreEnv("LOCAL_AI_QUALIFICATION_OVERRIDES_FILE", originalQualificationOverridesEnv);
  restoreEnv("LOCAL_AI_CUSTOM_CATALOG_FILE", originalCustomCatalogEnv);
  rmSync(tmp, { recursive: true, force: true });
});

function startedResult(error?: string): workloadApply.ApplyResult {
  return {
    action: "started",
    statusSection: {
      phase: "Running",
      serverPid: null,
      endpoint: null,
      lastTransitionTime: "t",
      conditions: [],
    },
    ...(error === undefined ? {} : { error }),
  };
}

function exposeDeps(): ExposeDeps {
  return {
    applyOne: (manifest): Promise<workloadApply.ApplyResult> => {
      applyOneCalls.push(manifest);
      return Promise.resolve(startedResult());
    },
    saveWorkload: (manifest): string => {
      saveWorkloadCalls.push(manifest);
      return "/tmp/x517.yaml";
    },
    getNodeClientByName: (): never => {
      throw new Error("no client");
    },
    listNodeRuns: () => [],
  };
}

function exposeArgs(extraArgs: string, inline = true): string[] {
  return [
    GLM_REL,
    "--node",
    "n517",
    "--name",
    "x517",
    ...(inline ? [`--extra-args=${extraArgs}`] : ["--extra-args", extraArgs]),
  ];
}

function expectExposeRefusal(code: number, reportedFlag: string): void {
  expect(applyOneCalls).toEqual([]);
  expect(saveWorkloadCalls).toEqual([]);
  expect(stderrText).toContain(`expose: --extra-args cannot carry ${reportedFlag}`);
  expect(code).toBe(1);
}

describe("#517 expose model-source flags", () => {
  test.each(MODEL_SOURCE_FLAGS)(
    "separate-form %s is refused before apply or save",
    async (flag) => {
      const code = await runExposeWithDeps(exposeArgs(`${flag} other/x.gguf`), exposeDeps());

      expectExposeRefusal(code, flag);
    },
  );

  test("space-separated --extra-args reports inline --model", async () => {
    const code = await runExposeWithDeps(exposeArgs("--model=other/x.gguf", false), exposeDeps());

    expectExposeRefusal(code, "--model");
  });

  test("underscore --hf_repo reports --hf-repo", async () => {
    const code = await runExposeWithDeps(exposeArgs("--hf_repo org/x"), exposeDeps());

    expectExposeRefusal(code, "--hf-repo");
  });

  test("guard: non-model-source extra args reach applyOne unchanged", async () => {
    const code = await runExposeWithDeps(exposeArgs("-md d.gguf -ngl 99"), exposeDeps());

    expect(code).toBe(0);
    expect(applyOneCalls).toHaveLength(1);
    expect(applyOneCalls[0]?.spec.extraArgs).toEqual(["-md", "d.gguf", "-ngl", "99"]);
    expect(saveWorkloadCalls).toHaveLength(1);
  });
});
