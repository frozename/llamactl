// Part of #518: pull file/candidate flag experimental and degraded pulled rels
import {
  type autotune,
  type MachineProfile,
  type pull,
  qualificationOverrides,
} from "@llamactl/core";
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runPull } from "../src/commands/pull.js";
import { __resetTestSeams, __setTestSeams, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdirSync, mkdtempSync, rmSync } from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";
const REPO = "fixture-org/pull-qualification";
const PROFILE: MachineProfile = "macbook-pro-48g";

const ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

type SubscribeHandlers = {
  onData: (e: unknown) => void;
  onError: (e: unknown) => void;
  onComplete: () => void;
  onStarted?: () => void;
};

interface RecordedInputs {
  pullFile: unknown[];
  pullCandidate: unknown[];
  autotuneAfterPull: unknown[];
}

interface ClientResults {
  pullFile: unknown;
  pullCandidate: unknown;
}

const TUNE_RESULT: autotune.MaybeTuneAfterPullResult = {
  preset: {
    ran: false,
    reason: { kind: "not-missing", message: "Model was already on disk" },
  },
  vision: {
    ran: false,
    reason: { kind: "auto-vision-disabled", message: "Not evaluated (preset skipped)" },
  },
};

function emptyInputs(): RecordedInputs {
  return { pullFile: [], pullCandidate: [], autotuneAfterPull: [] };
}

function fakeProcedure(
  inputs: unknown[],
  event: () => unknown,
): {
  subscribe: (input: unknown, handlers: SubscribeHandlers) => { unsubscribe: () => void };
} {
  return {
    subscribe: (input: unknown, handlers: SubscribeHandlers): { unsubscribe: () => void } => {
      inputs.push(input);
      queueMicrotask(() => {
        handlers.onData(event());
        handlers.onComplete();
      });
      return {
        unsubscribe(): void {
          return;
        },
      };
    },
  };
}

function pullClient(inputs: RecordedInputs, results: ClientResults): NodeClient {
  return new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "pullFile") {
          return fakeProcedure(inputs.pullFile, () => ({ type: "done", result: results.pullFile }));
        }
        if (prop === "pullCandidate") {
          return fakeProcedure(inputs.pullCandidate, () => ({
            type: "done-candidate",
            result: results.pullCandidate,
          }));
        }
        if (prop === "autotuneAfterPull") {
          return fakeProcedure(inputs.autotuneAfterPull, () => ({
            type: "done-tune",
            result: TUNE_RESULT,
          }));
        }
        return undefined;
      },
    },
  ) as NodeClient;
}

let tmp = "";
let qualificationOverridesFile = "";
let savedEnv: Record<string, string | undefined> = {};

function fileResult(rel: string, file = rel): pull.PullFileResult {
  return {
    repo: REPO,
    file,
    rel,
    target: join(tmp, "models", "pull-qualification"),
    wasMissing: true,
    requestedFiles: [file],
    mmproj: null,
    code: 0,
  };
}

function candidateResult(rel: string, file = rel): pull.PullCandidateResult {
  return {
    ...fileResult(rel, file),
    picked: { source: "requested", profile: PROFILE, eligible: [] },
  };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-pull-qualification-"));
  for (const dir of ["workloads", "models", "runtime", "bin", "dev"]) {
    mkdirSync(join(tmp, dir), { recursive: true });
  }
  qualificationOverridesFile = join(tmp, "qualification-overrides.tsv");
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: join(tmp, "workloads"),
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LOCAL_AI_RUNTIME_DIR: join(tmp, "runtime"),
    LLAMA_CPP_MODELS: join(tmp, "models"),
    LLAMA_CPP_BIN: join(tmp, "bin"),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: qualificationOverridesFile,
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "curated-models.tsv"),
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) restoreEnv(key, savedEnv[key]);
  __resetTestSeams();
  resetGlobals();
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  qualificationOverridesFile = "";
});

function setup(inputs: RecordedInputs, results: ClientResults): void {
  const cfg = configSchema.freshConfig();
  cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
  __setTestSeams({ config: cfg, nodeClient: pullClient(inputs, results) });
  setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });
}

function setupFile(inputs: RecordedInputs, result: pull.PullFileResult): void {
  setup(inputs, { pullFile: result, pullCandidate: candidateResult(result.rel, result.file) });
}

function setupCandidate(
  inputs: RecordedInputs,
  result: pull.PullCandidateResult | { error: string },
): void {
  setup(inputs, { pullFile: fileResult(PLAIN), pullCandidate: result });
}

type Stage = "experimental" | "candidate" | "validated" | "production" | "degraded";

function writeStage(rel: string, action: "pin" | "applied", stage: Stage): void {
  qualificationOverrides.writeQualificationOverride(qualificationOverridesFile, {
    rel,
    action,
    stage,
    author: "t",
    reason: "t",
  });
}

async function invoke(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const { result, stdout, stderr } = await captureProcessStreams(() => runPull(args));
  return { code: result, stdout, stderr };
}

function parseJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("#518 pull qualification stage", () => {
  test("R1 flags a catalog-experimental pulled file in text output", async () => {
    const inputs = emptyInputs();
    setupFile(inputs, fileResult(GLM));

    const result = await invoke(["file", REPO, GLM, "--no-tune"]);

    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")).toEqual([
      `Pulled ${GLM} (wasMissing=true)`,
      "qualification=experimental",
      "",
    ]);
  });

  test("R2 flags a pin-degraded pulled candidate in text output", async () => {
    writeStage(PLAIN, "pin", "degraded");
    const inputs = emptyInputs();
    setupCandidate(inputs, candidateResult(PLAIN));

    const result = await invoke(["candidate", REPO, PLAIN, "--no-tune"]);

    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")[1]).toBe("qualification=degraded");
  });

  test("R3 adds qualificationStage to pull file json for a catalog-experimental rel", async () => {
    const inputs = emptyInputs();
    setupFile(inputs, fileResult(GLM));

    const result = await invoke(["file", REPO, GLM, "--json", "--no-tune"]);

    expect(result.code).toBe(0);
    expect(parseJson(result.stdout)).toEqual({
      ...fileResult(GLM),
      tune: null,
      qualificationStage: "experimental",
    });
  });

  test("R4 adds qualificationStage to candidate json for an applied-degraded rel", async () => {
    writeStage(PLAIN, "applied", "degraded");
    const inputs = emptyInputs();
    setupCandidate(inputs, candidateResult(PLAIN));

    const result = await invoke(["candidate", REPO, PLAIN, "--json", "--no-tune"]);

    expect(result.code).toBe(0);
    expect(parseJson(result.stdout)).toEqual({
      ...candidateResult(PLAIN),
      tune: null,
      qualificationStage: "degraded",
    });
  });

  test("R5 prints the qualification line before the tune summary", async () => {
    const inputs = emptyInputs();
    setupFile(inputs, fileResult(GLM));

    const result = await invoke(["file", REPO, GLM]);

    expect(result.code).toBe(0);
    expect(result.stdout.split("\n").slice(0, 3)).toEqual([
      `Pulled ${GLM} (wasMissing=true)`,
      "qualification=experimental",
      "Auto-tune skipped: Model was already on disk",
    ]);
  });

  test("R6 documents the pull qualification signal in help", async () => {
    const result = await invoke(["--help"]);

    expect(result.code).toBe(0);
    const section = result.stdout.slice(
      result.stdout.indexOf("  pull file "),
      result.stdout.indexOf("All forms stream"),
    );
    expect(section).toContain("qualification=<stage>");
    expect(section).toContain("qualificationStage");
  });

  test("G1 unstaged and promotable pinned rels keep byte-identical output", async () => {
    for (const stage of [undefined, "validated", "candidate", "production"] as const) {
      if (stage !== undefined) writeStage(PLAIN, "pin", stage);

      const inputs = emptyInputs();
      setupFile(inputs, fileResult(PLAIN));

      const text = await invoke(["file", REPO, PLAIN, "--no-tune"]);
      expect(text.code).toBe(0);
      expect(text.stdout).toBe(`Pulled ${PLAIN} (wasMissing=true)\n`);

      const json = await invoke(["file", REPO, PLAIN, "--json", "--no-tune"]);
      expect(json.code).toBe(0);
      const parsed = parseJson(json.stdout);
      expect(parsed).toEqual({ ...fileResult(PLAIN), tune: null });
      expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
    }
  });

  test("G2 a failed pull stays unflagged and skips tuning", async () => {
    const failed = { ...fileResult(GLM), code: 1 };

    const textInputs = emptyInputs();
    setupFile(textInputs, failed);
    const text = await invoke(["file", REPO, GLM, "--no-tune"]);
    expect(text.code).toBe(1);
    expect(text.stdout).toBe("");

    const jsonInputs = emptyInputs();
    setupFile(jsonInputs, failed);
    const json = await invoke(["file", REPO, GLM, "--json", "--no-tune"]);
    expect(json.code).toBe(1);
    const parsed = parseJson(json.stdout);
    expect(parsed).toEqual(failed);
    expect(Object.hasOwn(parsed, "tune")).toBe(false);
    expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
  });

  test("G3 an alias-like input never inherits a pin on another rel", async () => {
    writeStage("fast", "pin", "degraded");
    const inputs = emptyInputs();
    setupFile(inputs, fileResult(PLAIN));

    const text = await invoke(["file", REPO, "fast", "--no-tune"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toBe(`Pulled ${PLAIN} (wasMissing=true)\n`);

    const json = await invoke(["file", REPO, "fast", "--json", "--no-tune"]);
    expect(json.code).toBe(0);
    const parsed = parseJson(json.stdout);
    expect(parsed).toEqual({ ...fileResult(PLAIN), tune: null });
    expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
  });

  test("G4 sends exactly the pull inputs without a qualification key", async () => {
    const inputs = emptyInputs();
    setup(inputs, { pullFile: fileResult(GLM), pullCandidate: candidateResult(PLAIN) });

    const file = await invoke(["file", REPO, GLM, "--no-tune"]);
    const candidate = await invoke(["candidate", REPO, PLAIN, "--no-tune"]);

    expect(file.code).toBe(0);
    expect(candidate.code).toBe(0);
    expect(inputs.pullFile).toEqual([{ repo: REPO, file: GLM }]);
    expect(inputs.pullCandidate).toEqual([{ repo: REPO, file: PLAIN }]);
  });

  test("G5 a candidate resolution error stays unflagged in json", async () => {
    const error = `Unable to resolve a candidate file for ${REPO}`;
    const inputs = emptyInputs();
    setupCandidate(inputs, { error });

    const result = await invoke(["candidate", REPO, "--json"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe(`${JSON.stringify({ error }, null, 2)}\n`);
    expect(Object.hasOwn(parseJson(result.stdout), "qualificationStage")).toBe(false);
  });
});
