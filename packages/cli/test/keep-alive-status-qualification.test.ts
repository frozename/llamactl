// Part of #518: keep-alive status flags experimental and degraded supervised rels
import { qualificationOverrides } from "@llamactl/core";
import { configSchema, type NodeClient } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runKeepAlive } from "../src/commands/keepAlive.js";
import { __resetTestSeams, __setTestSeams, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { captureProcessStreams, parseJsonRecord } from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";

const ENV_KEYS = [
  "LOCAL_AI_RUNTIME_DIR",
  "DEV_STORAGE",
  "LLAMA_CPP_LOGS",
  "LLAMACTL_CONFIG",
  "LOCAL_AI_QUALIFICATION_OVERRIDES_FILE",
  "LOCAL_AI_CUSTOM_CATALOG_FILE",
] as const;

type StateEntries = readonly (readonly [string, string])[];

interface StatusFixture {
  running: boolean;
  pid: number | null;
  verdict: string | null;
  state: Record<string, unknown> | null;
}

let tmpDir = "";
let runtimeDir = "";
let qualificationOverridesFile = "";
let savedEnv: Record<string, string | undefined> = {};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  tmpDir = mkdtempSync(join(tmpdir(), "llamactl-keepalive-status-test-"));
  runtimeDir = join(tmpDir, "runtime");
  qualificationOverridesFile = join(tmpDir, "qualification-overrides.tsv");
  process.env["LOCAL_AI_RUNTIME_DIR"] = runtimeDir;
  process.env["DEV_STORAGE"] = join(tmpDir, "dev-storage");
  process.env["LLAMA_CPP_LOGS"] = join(tmpDir, "logs");
  process.env["LLAMACTL_CONFIG"] = join(tmpDir, "config", "llamactl.yaml");
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = qualificationOverridesFile;
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmpDir, "curated-models.tsv");
  mkdirSync(runtimeDir, { recursive: true });
  __setTestSeams({ config: configSchema.freshConfig() });
  resetGlobals();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    restoreEnv(key, savedEnv[key]);
  }
  __resetTestSeams();
  resetGlobals();
  rmSync(tmpDir, { recursive: true, force: true });
});

function pinStage(rel: string, stage: "degraded" | "validated"): void {
  qualificationOverrides.writeQualificationOverride(qualificationOverridesFile, {
    rel,
    action: "pin",
    stage,
    author: "t",
    reason: "t",
  });
}

function writeState(body: string): void {
  writeFileSync(join(runtimeDir, "llama-keep-alive.state"), body);
}

function stateBody(entries: StateEntries): string {
  return `${entries.map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
}

function writeReadyState(model: string, target = "x"): void {
  writeState(
    stateBody([
      ["target", target],
      ["model", model],
      ["state", "ready"],
      ["restarts", "0"],
    ]),
  );
}

function setupRemoteSeam(status: StatusFixture): void {
  const cfg = configSchema.freshConfig();
  cfg.clusters[0]!.nodes.push({ name: "gpu1", endpoint: "https://gpu1.lan:7843" });
  const client = {
    keepAliveStatus: {
      query: (): Promise<StatusFixture> => Promise.resolve(status),
    },
  } as unknown as NodeClient;
  __setTestSeams({ config: cfg, nodeClient: client });
  setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });
}

async function invoke(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const { result: code, stdout, stderr } = await captureProcessStreams(() => runKeepAlive(args));
  return { code, stdout, stderr };
}

function expectTextFlag(stdout: string, rel: string, stage: string): void {
  const lines = stdout.split("\n");
  const modelIndex = lines.indexOf(`  model=${rel}`);
  expect(modelIndex).toBeGreaterThanOrEqual(0);
  expect(lines[modelIndex + 1]).toBe(`  qualification=${stage}`);
}

function unflaggedText(entries: StateEntries | null): string {
  const lines = ["keep-alive: stopped"];
  if (entries !== null) {
    for (const [key, value] of entries) lines.push(`  ${key}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}

function parsedState(entries: StateEntries | null): Record<string, unknown> | null {
  if (entries === null) return null;
  const state: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    state[key] =
      key === "restarts" || key === "backoff_seconds" ? Number.parseInt(value, 10) : value;
  }
  return state;
}

function unflaggedJson(entries: StateEntries | null): string {
  return `${JSON.stringify(
    { running: false, pid: null, verdict: null, state: parsedState(entries) },
    null,
    2,
  )}\n`;
}

function expectNoJsonFlag(stdout: string): void {
  const parsed = parseJsonRecord(stdout);
  expect(Object.hasOwn(parsed, "qualificationStage")).toBe(false);
}

describe("#518 keep-alive status qualification stage", () => {
  test("R1 flags a catalog-experimental supervised rel in local text output", async () => {
    writeReadyState(GLM);

    const result = await invoke(["status"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expectTextFlag(result.stdout, GLM, "experimental");
  });

  test("R2 flags a pin-degraded supervised rel in local text output", async () => {
    pinStage(PLAIN, "degraded");
    writeReadyState(PLAIN);

    const result = await invoke(["status"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expectTextFlag(result.stdout, PLAIN, "degraded");
  });

  test("R3 adds qualificationStage to local json without changing the original keys", async () => {
    writeReadyState(GLM);

    const result = await invoke(["status", "--json"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    const parsed = parseJsonRecord(result.stdout);
    expect(parsed["qualificationStage"]).toBe("experimental");
    expect(parsed["running"]).toBe(false);
    expect(parsed["pid"]).toBe(null);
    expect(parsed["verdict"]).toBe(null);
    expect(parsed["state"]).toEqual({
      target: "x",
      model: GLM,
      state: "ready",
      restarts: 0,
    });
  });

  test("R4 reads the local degraded pin on remote status and renders text and json", async () => {
    pinStage(PLAIN, "degraded");
    setupRemoteSeam({
      running: true,
      pid: 77,
      verdict: "alive",
      state: { target: "t", model: PLAIN, state: "ready", restarts: 0 },
    });

    const text = await invoke(["status"]);

    expect(text.code).toBe(0);
    expect(text.stderr).toBe("");
    expect(text.stdout).toBe(
      `keep-alive: running (pid=77)\n  target=t\n  model=${PLAIN}\n  qualification=degraded\n  state=ready\n  restarts=0\n`,
    );

    const json = await invoke(["status", "--json"]);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    const parsed = parseJsonRecord(json.stdout);
    expect(parsed["qualificationStage"]).toBe("degraded");
  });

  test("R5 help documents the qualification signal", async () => {
    const result = await invoke(["--help"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("qualification=<stage>");
  });

  test("G1 unstaged and validated rels keep byte-identical output", async () => {
    const entries: StateEntries = [
      ["target", "x"],
      ["model", PLAIN],
      ["state", "ready"],
      ["restarts", "0"],
    ];
    for (const stage of [undefined, "validated"] as const) {
      if (stage !== undefined) pinStage(PLAIN, stage);
      writeState(stateBody(entries));

      const text = await invoke(["status"]);
      expect(text.code).toBe(1);
      expect(text.stderr).toBe("");
      expect(text.stdout).toBe(unflaggedText(entries));

      const json = await invoke(["status", "--json"]);
      expect(json.code).toBe(1);
      expect(json.stderr).toBe("");
      expect(json.stdout).toBe(unflaggedJson(entries));
    }
  });

  test("G2 pending, unknown, missing-model and missing-state snapshots stay unchanged", async () => {
    const cases: { name: string; body: string | null; entries: StateEntries | null }[] = [
      { name: "no state file", body: null, entries: null },
      {
        name: "no model line",
        body: "target=x\nstate=ready\nrestarts=0\n",
        entries: [
          ["target", "x"],
          ["state", "ready"],
          ["restarts", "0"],
        ],
      },
      {
        name: "model pending",
        body: "target=x\nmodel=pending\nstate=ready\nrestarts=0\n",
        entries: [
          ["target", "x"],
          ["model", "pending"],
          ["state", "ready"],
          ["restarts", "0"],
        ],
      },
      {
        name: "model unknown",
        body: "target=x\nmodel=unknown\nstate=ready\nrestarts=0\n",
        entries: [
          ["target", "x"],
          ["model", "unknown"],
          ["state", "ready"],
          ["restarts", "0"],
        ],
      },
    ];
    for (const fixture of cases) {
      if (fixture.body !== null) writeState(fixture.body);

      const text = await invoke(["status"]);
      expect(text.code, fixture.name).toBe(1);
      expect(text.stderr, fixture.name).toBe("");
      expect(text.stdout, fixture.name).toBe(unflaggedText(fixture.entries));

      const json = await invoke(["status", "--json"]);
      expect(json.code, fixture.name).toBe(1);
      expect(json.stderr, fixture.name).toBe("");
      expect(json.stdout).toBe(unflaggedJson(fixture.entries));
    }
  });

  test("G3 the flag keys off model rather than target", async () => {
    const entries: StateEntries = [
      ["target", GLM],
      ["model", PLAIN],
      ["state", "ready"],
      ["restarts", "0"],
    ];
    writeState(stateBody(entries));

    const text = await invoke(["status"]);
    expect(text.code).toBe(1);
    expect(text.stderr).toBe("");
    expect(text.stdout).toBe(unflaggedText(entries));

    const json = await invoke(["status", "--json"]);
    expect(json.code).toBe(1);
    expect(json.stderr).toBe("");
    expectNoJsonFlag(json.stdout);
  });
});
