// Part of #517
// RED tests pinning local `llamactl server start` refusal of llama-server
// model-source flags in pass-through extra args. At the pinned base the args
// are written into the ModelRun and dispatched unchanged; every RED case
// therefore fails first on the recorded serverStart.subscribe input, never on
// an import, type or exit-code assertion alone.
import type { NodeClient } from "@llamactl/remote";

import { configSchema, workloadSchema, workloadStore } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runServer } from "../src/commands/server.js";
import { __resetTestSeams, __setTestSeams, resetGlobals } from "../src/dispatcher.js";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "../src/safe-fs.js";

const GROUP_LABEL = "llamactl.io/residency-group";
const GROUP = "z13-large-gpu";

const ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LOCAL_AI_RUNTIME_DIR",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
  "LLAMA_CPP_MODELS",
  "LLAMA_CPP_BIN",
  "LLAMACTL_NODE_NAME",
] as const;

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

type SubscribeHandlers = {
  onData: (e: unknown) => void;
  onError: (e: unknown) => void;
  onComplete: () => void;
  onStarted?: () => void;
};

type StartRun = {
  code: number;
  stderr: string;
  inputs: unknown[];
};

let tmp = "";
let workloadsDir = "";
let savedEnv: Record<string, string | undefined> = {};
let stderrChunks: string[] = [];
let stdoutChunks: string[] = [];

const origStderrWrite = process.stderr.write.bind(process.stderr);
const origStdoutWrite = process.stdout.write.bind(process.stdout);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-server-start-517-"));
  workloadsDir = join(tmp, "workloads");
  const modelsDir = join(tmp, "models");
  const runtimeDir = join(tmp, "runtime");
  const binDir = join(tmp, "bin");
  for (const dir of [workloadsDir, modelsDir, runtimeDir, binDir, join(tmp, "residency-state")]) {
    mkdirSync(dir, { recursive: true });
  }
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "residency-state", "operations.sqlite"),
    LOCAL_AI_RUNTIME_DIR: runtimeDir,
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(tmp, "qualification-overrides.tsv"),
    LOCAL_AI_CUSTOM_CATALOG_FILE: join(tmp, "curated-models.tsv"),
    LLAMA_CPP_MODELS: modelsDir,
    LLAMA_CPP_BIN: binDir,
    LLAMACTL_NODE_NAME: "local",
  });
  stderrChunks = [];
  stdoutChunks = [];
  __setTestSeams({ config: configSchema.freshConfig() });
  resetGlobals();
  process.stderr.write = (chunk: string | Uint8Array, ..._rest: unknown[]): boolean => {
    if (typeof chunk === "string") stderrChunks.push(chunk);
    return true;
  };
  process.stdout.write = (chunk: string | Uint8Array, ..._rest: unknown[]): boolean => {
    if (typeof chunk === "string") stdoutChunks.push(chunk);
    return true;
  };
});

afterEach(() => {
  process.stderr.write = origStderrWrite;
  process.stdout.write = origStdoutWrite;
  __resetTestSeams();
  resetGlobals();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

function writeModelRun(
  name: string,
  options: { labels?: Record<string, string>; annotations?: Record<string, string> } = {},
): void {
  workloadStore.saveWorkload(
    workloadSchema.ModelRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: {
        name,
        ...(options.labels === undefined ? {} : { labels: options.labels }),
        ...(options.annotations === undefined ? {} : { annotations: options.annotations }),
      },
      spec: {
        node: "local",
        enabled: true,
        target: { kind: "rel", value: `${name}/missing.gguf` },
      },
    }),
    workloadsDir,
  );
}

const START_DONE_RESULT = {
  ok: true,
  pid: 4242,
  endpoint: "http://127.0.0.1:18080",
  advertisedEndpoint: "http://127.0.0.1:18080",
  tunedProfile: null,
  retried: false,
};

// The done event is deferred to a microtask so the subscribeRemote Promise
// constructor finishes before any handler fires.
function startClient(inputs: unknown[]): NodeClient {
  return {
    serverStart: {
      subscribe: (input: unknown, handlers: SubscribeHandlers) => {
        inputs.push(input);
        queueMicrotask(() => {
          handlers.onData({ type: "done", result: START_DONE_RESULT });
          handlers.onComplete();
        });
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        return { unsubscribe: (): void => {} };
      },
    },
  } as unknown as NodeClient;
}

async function runStartWithExtra(extra: readonly string[]): Promise<StartRun> {
  const inputs: unknown[] = [];
  __setTestSeams({ config: configSchema.freshConfig(), nodeClient: startClient(inputs) });
  const code = await runServer(["start", "--name", "w", "w/missing.gguf", "--", ...extra]);
  return { code, stderr: stderrChunks.join(""), inputs };
}

function expectStartRefusal(run: StartRun, reportedFlag: string): void {
  expect(run.inputs).toEqual([]);
  expect(run.stderr).toContain(`server start: extra args cannot carry ${reportedFlag}`);
  expect(run.code).toBe(1);
}

describe("#517 server start model-source flags", () => {
  test.each(MODEL_SOURCE_FLAGS)(
    "separate-form %s is refused before the workload is saved or dispatched",
    async (flag) => {
      const run = await runStartWithExtra([flag, "other/x.gguf"]);

      expectStartRefusal(run, flag);
      expect(readdirSync(workloadsDir)).toEqual([]);
    },
  );

  test.each([
    ["--model=other/x.gguf", "--model"],
    ["--hf-repo=org/x", "--hf-repo"],
  ] as const)("inline form %s reports %s", async (token, reportedFlag) => {
    const run = await runStartWithExtra([token]);

    expectStartRefusal(run, reportedFlag);
    expect(readdirSync(workloadsDir)).toEqual([]);
  });

  test("underscore separate-form --hf_repo reports --hf-repo", async () => {
    const run = await runStartWithExtra(["--hf_repo", "org/x"]);

    expectStartRefusal(run, "--hf-repo");
    expect(readdirSync(workloadsDir)).toEqual([]);
  });

  test("underscore inline --model_url reports --model-url", async () => {
    const run = await runStartWithExtra(["--model_url=http://x"]);

    expectStartRefusal(run, "--model-url");
    expect(readdirSync(workloadsDir)).toEqual([]);
  });

  test("the first model-source offender is reported", async () => {
    const run = await runStartWithExtra(["-ngl", "99", "-hf", "org/a", "-m", "x.gguf"]);

    expect(run.inputs).toEqual([]);
    expect(run.stderr).toContain("server start: extra args cannot carry -hf");
    expect(run.stderr).not.toContain("server start: extra args cannot carry -m");
    expect(run.code).toBe(1);
  });

  test("a refused start leaves a stored ModelRun untouched", async () => {
    writeModelRun("w", { labels: { [GROUP_LABEL]: GROUP } });
    const before = workloadStore.loadWorkloadByName("w");

    const run = await runStartWithExtra(["-m", "other/x.gguf"]);

    expect(run.inputs).toEqual([]);
    const stored = workloadStore.loadWorkloadByName("w");
    expect(stored.spec.target.value).toBe("w/missing.gguf");
    expect(stored.spec.extraArgs).toEqual(before.spec.extraArgs);
    expect(stored.spec.extraArgs).not.toContain("-m");
    expect(stored.metadata.labels).toEqual({ [GROUP_LABEL]: GROUP });
    expect(run.stderr).toContain("server start: extra args cannot carry -m");
    expect(run.code).toBe(1);
  });

  test("guard: draft-model flags and ordinary args reach serverStart.subscribe", async () => {
    const extraArgs = ["--model-draft", "d.gguf", "-md", "d.gguf", "-ngl", "99", "--alias", "foo"];
    const inputs: unknown[] = [];
    __setTestSeams({ config: configSchema.freshConfig(), nodeClient: startClient(inputs) });

    const code = await runServer(["start", "--name", "w", "w/missing.gguf", "--", ...extraArgs]);

    expect(code).toBe(0);
    expect(inputs).toEqual([{ workload: "w", target: "w/missing.gguf", extraArgs }]);
  });

  test("guard: a start without -- still records the S2 input shape", async () => {
    const inputs: unknown[] = [];
    __setTestSeams({ config: configSchema.freshConfig(), nodeClient: startClient(inputs) });

    const code = await runServer(["start", "--name", "w", "--timeout=30", "w/missing.gguf"]);

    expect(code).toBe(0);
    expect(inputs).toEqual([{ workload: "w", target: "w/missing.gguf", timeoutSeconds: 30 }]);
  });
});
