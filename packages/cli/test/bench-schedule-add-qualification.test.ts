// Part of #518
import { qualificationOverrides } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runBenchSchedule } from "../src/commands/bench-schedule.js";
import * as benchCmd from "../src/commands/bench.js";
import { resetGlobals, setGlobals } from "../src/dispatcher.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

interface ScheduleShape {
  id: string;
  node: string;
  rel: string;
  mode: string;
  intervalSeconds: number;
  enabled: boolean;
  lastRunAt: string | null;
  lastError: string | null;
  kind?: "preset" | "suite";
  suite?: string;
}

interface AddInput {
  id: string;
  node: string;
  rel: string;
  mode?: "auto" | "text" | "vision";
  intervalSeconds: number;
  kind?: "preset" | "suite";
  suite?: string;
  engine?: string;
  slots?: number;
  quant?: string;
  ctx?: number;
  flags?: string[];
  hfRevision?: string;
}

interface RecentEntry {
  ts: string;
  id: string;
  rel: string;
  node: string;
  ok: boolean;
  message?: string;
}

interface LoopStatusShape {
  running: boolean;
  tickIntervalMs: number;
  lastTickAt: string | null;
  nextTickAt: string | null;
  inflight: boolean;
  recent: RecentEntry[];
}

interface BenchScheduleCaller {
  benchScheduleList: () => Promise<ScheduleShape[]>;
  benchScheduleAdd: (input: AddInput) => Promise<ScheduleShape[]>;
  benchScheduleRemove: (input: { id: string }) => Promise<ScheduleShape[]>;
  benchScheduleToggle: (input: { id: string; enabled: boolean }) => Promise<ScheduleShape[]>;
  benchSchedulerStatus: () => Promise<LoopStatusShape>;
  benchSchedulerStart: (input?: { tickIntervalSeconds?: number }) => Promise<LoopStatusShape>;
  benchSchedulerStop: () => Promise<LoopStatusShape>;
  benchSchedulerKick: () => Promise<LoopStatusShape>;
}

interface BenchScheduleSeams {
  caller: BenchScheduleCaller;
  waitForShutdown?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const PLAIN = "gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q8_0.gguf";
const UNMAPPED = "org/repo/a.gguf";

let tmp = "";
let stdoutText = "";
let stderrText = "";
let addInputs: AddInput[] = [];
let addError: Error | null = null;
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);
const originalConfigEnv = process.env["LLAMACTL_CONFIG"];
const originalRuntimeDirEnv = process.env["LOCAL_AI_RUNTIME_DIR"];
const originalQualificationOverridesEnv = process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"];
const originalCustomCatalogEnv = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-bench-schedule-add-518-"));
  stdoutText = "";
  stderrText = "";
  addInputs = [];
  addError = null;
  process.stdout.write = (chunk: string | Uint8Array): true => {
    stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.stderr.write = (chunk: string | Uint8Array): true => {
    stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  process.env["LOCAL_AI_RUNTIME_DIR"] = tmp;
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = join(tmp, "qualification-overrides.tsv");
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(tmp, "curated-models.tsv");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "kubeconfig");
  resetGlobals();
});

afterEach(() => {
  process.stdout.write = originalStdoutWrite;
  process.stderr.write = originalStderrWrite;
  restoreEnv("LLAMACTL_CONFIG", originalConfigEnv);
  restoreEnv("LOCAL_AI_RUNTIME_DIR", originalRuntimeDirEnv);
  restoreEnv("LOCAL_AI_QUALIFICATION_OVERRIDES_FILE", originalQualificationOverridesEnv);
  restoreEnv("LOCAL_AI_CUSTOM_CATALOG_FILE", originalCustomCatalogEnv);
  resetBenchScheduleSeams();
  resetGlobals();
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

function loopStatus(): LoopStatusShape {
  return {
    running: false,
    tickIntervalMs: 60_000,
    lastTickAt: null,
    nextTickAt: null,
    inflight: false,
    recent: [],
  };
}

function setBenchScheduleSeams(seams: BenchScheduleSeams): void {
  const fn: unknown = Reflect.get(benchCmd, "__setBenchScheduleTestSeams");
  expect(typeof fn).toBe("function");
  if (typeof fn !== "function") throw new Error("unreachable: seam setter missing");
  (fn as (seams: BenchScheduleSeams) => void)(seams);
}

function resetBenchScheduleSeams(): void {
  const fn: unknown = Reflect.get(benchCmd, "__resetBenchScheduleTestSeams");
  if (typeof fn === "function") (fn as () => void)();
}

function installFakeCaller(): void {
  const schedules: ScheduleShape[] = [];
  const caller: BenchScheduleCaller = {
    benchScheduleList: () => Promise.resolve(schedules),
    benchScheduleAdd: (input) => {
      addInputs.push(input);
      return addError === null ? Promise.resolve(schedules) : Promise.reject(addError);
    },
    benchScheduleRemove: () => Promise.resolve(schedules),
    benchScheduleToggle: () => Promise.resolve(schedules),
    benchSchedulerStatus: () => Promise.resolve(loopStatus()),
    benchSchedulerStart: () => Promise.resolve(loopStatus()),
    benchSchedulerStop: () => Promise.resolve(loopStatus()),
    benchSchedulerKick: () => Promise.resolve(loopStatus()),
  };
  setBenchScheduleSeams({ caller });
}

async function runScheduleAdd(args: readonly string[]): Promise<number> {
  setGlobals({ nodeName: "gpu1", contextName: null, configPath: null });
  stdoutText = "";
  stderrText = "";
  return await runBenchSchedule(["add", ...args]);
}

function overridesFile(): string {
  return join(tmp, "qualification-overrides.tsv");
}

function writePin(rel: string, stage: "candidate" | "degraded" | "production" | "validated"): void {
  qualificationOverrides.writeQualificationOverride(overridesFile(), {
    rel,
    action: "pin",
    stage,
    author: "t",
    reason: "t",
  });
}

describe("llamactl bench schedule add qualification output (#518)", () => {
  test("R1: add prints the experimental catalog stage on a second line", async () => {
    installFakeCaller();

    const code = await runScheduleAdd(["glm", "--rel", GLM, "--every", "1d"]);

    expect(code).toBe(0);
    expect(stdoutText).toBe("added glm\n  qualification=experimental\n");
    expect(stderrText).toBe("");
  });

  test("R2: add prints a degraded qualification pin on a second line", async () => {
    writePin(PLAIN, "degraded");
    installFakeCaller();

    const code = await runScheduleAdd(["plain", "--rel", PLAIN, "--every", "1d"]);

    expect(code).toBe(0);
    expect(stdoutText).toBe("added plain\n  qualification=degraded\n");
    expect(stderrText).toBe("");
  });

  test("R3: add prints a degraded applied override on a second line", async () => {
    qualificationOverrides.writeAppliedStage(
      overridesFile(),
      { rel: PLAIN, from: "validated", to: "degraded" },
      "t",
    );
    installFakeCaller();

    const code = await runScheduleAdd(["plain", "--rel", PLAIN, "--every", "1d"]);

    expect(code).toBe(0);
    expect(stdoutText.endsWith("\n  qualification=degraded\n")).toBe(true);
    expect(stderrText).toBe("");
  });

  test("R4: add help documents the qualification second line", async () => {
    installFakeCaller();

    const code = await runScheduleAdd(["--help"]);

    expect(code).toBe(0);
    const norm = (s: string): string => s.replaceAll(/\s+/g, " ");
    const sentence =
      "When <rel>'s routing stage (catalog stage with qualification pin/applied overrides, #518) " +
      "is experimental or degraded, a second line '  qualification=<stage>' follows 'added <id>'.";
    expect(norm(stdoutText)).toContain(norm(sentence));
  });

  test("G1: an unmapped rel keeps the one-line add output", async () => {
    installFakeCaller();

    const code = await runScheduleAdd(["u1", "--rel", UNMAPPED, "--every", "1d"]);

    expect(code).toBe(0);
    expect(stdoutText).toBe("added u1\n");
    expect(stderrText).toBe("");
  });

  test("G2: ladder pins keep GLM add output unflagged", async () => {
    installFakeCaller();

    for (const stage of ["validated", "candidate", "production"] as const) {
      writePin(GLM, stage);
      const code = await runScheduleAdd(["glm", "--rel", GLM, "--every", "1d"]);

      expect(code).toBe(0);
      expect(stdoutText).toBe("added glm\n");
      expect(stdoutText).not.toContain("qualification=");
      expect(stderrText).toBe("");
    }
  });

  test("G3: a control-plane failure keeps the existing error output", async () => {
    addError = new Error("boom");
    installFakeCaller();

    const code = await runScheduleAdd(["glm", "--rel", GLM, "--every", "1d"]);

    expect(code).toBe(1);
    expect(stdoutText).toBe("");
    expect(stderrText).toBe("bench schedule add: boom\n");
  });

  test("G4: a plan refusal never calls the control plane", async () => {
    installFakeCaller();

    const code = await runScheduleAdd(["glm", "--rel", GLM]);

    expect(code).toBe(1);
    expect(stdoutText).toBe("");
    expect(stderrText).toBe("bench schedule add: --every is required\n");
    expect(addInputs).toEqual([]);
  });

  test("G5: the add input is unchanged by qualification lookup", async () => {
    installFakeCaller();

    const code = await runScheduleAdd(["glm", "--rel", GLM, "--every", "1d"]);

    expect(code).toBe(0);
    expect(addInputs).toEqual([
      { id: "glm", node: "gpu1", rel: GLM, mode: "auto", intervalSeconds: 86_400 },
    ]);
  });
});
