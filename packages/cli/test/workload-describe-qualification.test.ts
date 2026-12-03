// Part of frozename/llamactl#518: describe workload flags experimental and degraded rels
import { type NodeClient, workloadSchema, workloadStore } from "@llamactl/remote";
import { ModelHostManifestSchema } from "@llamactl/remote/workload/modelhost-schema";
import { saveModelHost } from "@llamactl/remote/workload/modelhost-store";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  runDescribe,
} from "../src/commands/workload.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { parseJsonRecord } from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GEMMA = "gemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf";
const PLAIN = "fake-org/fake-model.gguf";
const MLX = "mlx-community/Qwen3-8B-MLX-4bit";

const HOST_STATUS = { state: "Running", pid: 4242, specHash: "abc" } as const;

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-describe-qualification-"));
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  process.env["LOCAL_AI_QUALIFICATION_OVERRIDES_FILE"] = join(tmp, "qualification-overrides.tsv");
  Reflect.deleteProperty(process.env, "LOCAL_AI_CUSTOM_CATALOG_FILE");
  mkdirSync(process.env["LLAMACTL_WORKLOADS_DIR"], { recursive: true });
  mkdirSync(process.env["LOCAL_AI_RUNTIME_DIR"], { recursive: true });
});

afterEach(() => {
  __resetWorkloadTestSeams();
  process.env = { ...originalEnv };
  rmSync(tmp, { recursive: true, force: true });
});

function withCapturedIo<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const stdoutOrig = process.stdout.write.bind(process.stdout);
  const stderrOrig = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };

  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  return fn()
    .then((result) => ({ result, stdout, stderr }))
    .finally(() => {
      process.stdout.write = stdoutOrig;
      process.stderr.write = stderrOrig;
    });
}

function writeModelRun(name: string, rel: string): void {
  workloadStore.saveWorkload(
    workloadSchema.ModelRunSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelRun",
      metadata: { name },
      spec: { node: "local", target: { kind: "rel", value: rel } },
    }),
  );
}

function writeHost(name: string, node: string, rel: string): void {
  saveModelHost(
    ModelHostManifestSchema.parse({
      apiVersion: "llamactl/v1",
      kind: "ModelHost",
      metadata: { name },
      spec: {
        engine: "omlx",
        node,
        binary: join(tmp, "omlx"),
        endpoint: { host: "127.0.0.1", port: 8121 },
        hostedModels: [{ rel }],
        extraArgs: [],
      },
    }),
  );
}

function writeOverrides(rows: { rel: string; action: "pin" | "applied"; stage: string }[]): void {
  writeFileSync(
    join(tmp, "qualification-overrides.tsv"),
    rows
      .map(
        (row) =>
          `${row.rel}\t${row.action}\t${row.stage}\ttest\tdescribe flag\t2026-11-29T00:00:00Z\n`,
      )
      .join(""),
  );
}

function seamClient(rel: string): void {
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        modelHostStatus: {
          query: () => Promise.resolve(HOST_STATUS),
        },
        serverStatus: {
          query: () => Promise.resolve({ state: "up", rel, pid: 99 }),
        },
      }) as unknown as NodeClient,
    nodeQueryTimeoutMs: 1_000,
  });
}

function expectOrderedQualificationLine(stdout: string, line: string): void {
  const lines = stdout.split("\n");
  const restartIndex = lines.findIndex((l) => l.startsWith("RestartPolicy:"));
  const liveStatusIndex = lines.findIndex((l) => l.startsWith("LiveStatus:"));
  const qualificationIndex = lines.indexOf(line);
  expect(restartIndex).toBeGreaterThan(-1);
  expect(liveStatusIndex).toBeGreaterThan(-1);
  expect(qualificationIndex).toBeGreaterThan(-1);
  expect(qualificationIndex).toBeGreaterThan(restartIndex);
  expect(qualificationIndex).toBeLessThan(liveStatusIndex);
}

function expectNoTextQualification(stdout: string): void {
  expect(stdout.split("\n").filter((line) => line.startsWith("Qualification:"))).toEqual([]);
}

test("R1: json flags an experimental catalog rel on a ModelRun", async () => {
  writeModelRun("exp-run", GLM);
  seamClient(GLM);

  const { result, stdout } = await withCapturedIo(() =>
    runDescribe(["workload", "exp-run", "--json"]),
  );

  expect(result).toBe(0);
  expect(parseJsonRecord(stdout)["qualificationStage"]).toBe("experimental");
});

test("R2: json flags a pin-degraded rel on a local ModelHost", async () => {
  writeHost("deg-host", "local", GEMMA);
  writeOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);
  seamClient(GEMMA);

  const { result, stdout } = await withCapturedIo(() =>
    runDescribe(["workload", "deg-host", "--json"]),
  );

  expect(result).toBe(0);
  expect(parseJsonRecord(stdout)["qualificationStage"]).toBe("degraded");
});

test("R3: json flags an applied-degraded rel on a local ModelHost", async () => {
  writeHost("deg-host", "local", GEMMA);
  writeOverrides([{ rel: GEMMA, action: "applied", stage: "degraded" }]);
  seamClient(GEMMA);

  const { result, stdout } = await withCapturedIo(() =>
    runDescribe(["workload", "deg-host", "--json"]),
  );

  expect(result).toBe(0);
  expect(parseJsonRecord(stdout)["qualificationStage"]).toBe("degraded");
});

test("R4: json flags a pin-degraded rel on a remote ModelHost and keeps controllerHistory", async () => {
  writeHost("far-host", "far-node", GEMMA);
  writeOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);
  seamClient(GEMMA);

  const { result, stdout } = await withCapturedIo(() =>
    runDescribe(["workload", "far-host", "--json"]),
  );

  expect(result).toBe(0);
  const parsed = parseJsonRecord(stdout);
  expect("controllerHistory" in parsed).toBe(true);
  expect(parsed["qualificationStage"]).toBe("degraded");
});

test("R5: text prints the experimental qualification line between RestartPolicy and LiveStatus", async () => {
  writeModelRun("exp-run", GLM);
  seamClient(GLM);

  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "exp-run"]));

  expect(result).toBe(0);
  expectOrderedQualificationLine(
    stdout,
    "Qualification: experimental (served only on an exact model pin)",
  );
});

test("R6: text prints the degraded qualification line between RestartPolicy and LiveStatus", async () => {
  writeHost("deg-host", "local", GEMMA);
  writeOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);
  seamClient(GEMMA);

  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "deg-host"]));

  expect(result).toBe(0);
  expectOrderedQualificationLine(
    stdout,
    "Qualification: degraded (served but ranked behind healthy routes)",
  );
});

test("R7: describe workload help documents the qualification field and line", async () => {
  const { result, stdout } = await withCapturedIo(() => runDescribe(["workload", "x", "--help"]));

  expect(result).toBe(0);
  expect(stdout).toContain("Qualification:");
  expect(stdout).toContain("qualificationStage");
});

test("G1: unflagged workloads carry no json field and no text qualification line", async () => {
  writeModelRun("plain-run", PLAIN);
  writeHost("mlx-host", "local", MLX);
  seamClient(PLAIN);

  const runJson = await withCapturedIo(() => runDescribe(["workload", "plain-run", "--json"]));
  const hostJson = await withCapturedIo(() => runDescribe(["workload", "mlx-host", "--json"]));

  expect(runJson.result).toBe(0);
  expect(hostJson.result).toBe(0);
  expect("qualificationStage" in parseJsonRecord(runJson.stdout)).toBe(false);
  expect("qualificationStage" in parseJsonRecord(hostJson.stdout)).toBe(false);

  const runText = await withCapturedIo(() => runDescribe(["workload", "plain-run"]));
  const hostText = await withCapturedIo(() => runDescribe(["workload", "mlx-host"]));

  expect(runText.result).toBe(0);
  expect(hostText.result).toBe(0);
  expectNoTextQualification(runText.stdout);
  expectNoTextQualification(hostText.stdout);
});

test("G2: a validated pin after an applied degraded row leaves the ModelHost unflagged", async () => {
  writeHost("pin-host", "local", GEMMA);
  writeOverrides([
    { rel: GEMMA, action: "applied", stage: "degraded" },
    { rel: GEMMA, action: "pin", stage: "validated" },
  ]);
  seamClient(GEMMA);

  const jsonRun = await withCapturedIo(() => runDescribe(["workload", "pin-host", "--json"]));

  expect(jsonRun.result).toBe(0);
  expect("qualificationStage" in parseJsonRecord(jsonRun.stdout)).toBe(false);

  const textRun = await withCapturedIo(() => runDescribe(["workload", "pin-host"]));

  expect(textRun.result).toBe(0);
  expectNoTextQualification(textRun.stdout);
});

test("G3: json keeps liveStatus and manifest unchanged", async () => {
  writeModelRun("status-run", PLAIN);
  writeHost("status-host", "local", MLX);
  seamClient(PLAIN);

  const runJson = await withCapturedIo(() => runDescribe(["workload", "status-run", "--json"]));
  const hostJson = await withCapturedIo(() => runDescribe(["workload", "status-host", "--json"]));

  expect(runJson.result).toBe(0);
  const runParsed = parseJsonRecord(runJson.stdout);
  expect(runParsed["liveStatus"]).toEqual({ state: "up", rel: PLAIN, pid: 99 });
  expect(runParsed["manifest"]).toMatchObject({ metadata: { name: "status-run" } });

  expect(hostJson.result).toBe(0);
  const hostParsed = parseJsonRecord(hostJson.stdout);
  expect(hostParsed["liveStatus"]).toEqual(HOST_STATUS);
  expect(hostParsed["manifest"]).toMatchObject({ metadata: { name: "status-host" } });
});

test("G4: an unknown workload still exits 1 with a describe stderr line", async () => {
  const { result, stdout, stderr } = await withCapturedIo(() =>
    runDescribe(["workload", "missing-workload"]),
  );

  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr.split("\n").some((line) => line.startsWith("describe:"))).toBe(true);
});
