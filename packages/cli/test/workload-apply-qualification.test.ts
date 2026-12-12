// Part of frozename/llamactl#518: llamactl apply flags experimental and degraded rels
import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  runApply,
} from "../src/commands/workload.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { parseJsonRecord } from "./helpers.js";

const GLM = "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";
const GEMMA = "gemma-4-31B-it-GGUF/gemma-4-31B-it-UD-Q4_K_XL.gguf";
const PLAIN = "fake-org/fake-model.gguf";

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-qualification-"));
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

function writeModelRunManifest(
  name: string,
  rel: string,
  options?: { expectedMemoryGiB?: number },
): string {
  const manifestPath = join(tmp, `${name}.yaml`);
  writeFileSync(
    manifestPath,
    [
      "apiVersion: llamactl/v1",
      "kind: ModelRun",
      "metadata:",
      `  name: ${name}`,
      "spec:",
      "  node: gpu1",
      "  enabled: true",
      "  target:",
      "    kind: rel",
      `    value: ${rel}`,
      "  resources:",
      `    expectedMemoryGiB: ${String(options?.expectedMemoryGiB ?? 1)}`,
      "  restartPolicy: Always",
      "",
    ].join("\n"),
    "utf8",
  );
  return manifestPath;
}

function writeNodeRunFile(name: string, node: string, memoryGiB: number): void {
  writeFileSync(
    join(process.env["LLAMACTL_WORKLOADS_DIR"]!, `${name}.yaml`),
    [
      "apiVersion: llamactl/v1",
      "kind: NodeRun",
      "metadata:",
      `  name: ${name}`,
      "spec:",
      `  node: ${node}`,
      "  budget:",
      `    memoryGiB: ${String(memoryGiB)}`,
      "",
    ].join("\n"),
    "utf8",
  );
}

function writeHostManifest(rel: string): string {
  const binary = join(tmp, "omlx");
  writeFileSync(binary, "", "utf8");
  const manifestPath = join(tmp, "mlx-host.yaml");
  writeFileSync(
    manifestPath,
    [
      "apiVersion: llamactl/v1",
      "kind: ModelHost",
      "metadata:",
      "  name: mlx-host",
      "spec:",
      "  enabled: true",
      "  node: gpu1",
      "  engine: omlx",
      `  binary: ${binary}`,
      "  resources:",
      "    expectedMemoryGiB: 1",
      "  endpoint:",
      "    host: 127.0.0.1",
      "    port: 8094",
      "  hostedModels:",
      `    - rel: ${rel}`,
      "  extraArgs: []",
      "  timeoutSeconds: 60",
      "",
    ].join("\n"),
    "utf8",
  );
  return manifestPath;
}

function writeOverrides(rows: { rel: string; action: "pin" | "applied"; stage: string }[]): void {
  writeFileSync(
    join(tmp, "qualification-overrides.tsv"),
    rows
      .map(
        (row) =>
          `${row.rel}\t${row.action}\t${row.stage}\ttest\tapply flag\t2026-12-01T00:00:00Z\n`,
      )
      .join(""),
  );
}

function stubModelRunClient(rel: string, state: "up" | "down" = "up"): void {
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        serverStatus: {
          query: () =>
            Promise.resolve({
              state,
              rel,
              extraArgs: [],
              pid: 4242,
              endpoint: "http://127.0.0.1:8080",
              host: null,
              port: null,
              binary: null,
            }),
        },
        serverStart: {
          subscribe: () => {
            throw new Error("serverStart must not be called");
          },
        },
        nodeFacts: {
          query: () => Promise.resolve({ memBytes: 64 * 1024 ** 3 }),
        },
      }) as unknown as NodeClient,
  });
}

function stubStartClient(): void {
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        modelHostStart: {
          subscribe: (
            _input: unknown,
            cb: { onData: (evt: unknown) => void; onComplete: () => void },
          ) => {
            queueMicrotask(() => {
              cb.onData({ type: "done", result: { ok: true, pid: 3333, state: "Running" } });
              cb.onComplete();
            });
            return { unsubscribe: (): void => undefined };
          },
        },
        modelHostStatus: {
          query: () => Promise.resolve({ state: "Running", pid: 3333 }),
        },
        nodeFacts: {
          query: () => Promise.resolve({ memBytes: 64 * 1024 ** 3 }),
        },
      }) as unknown as NodeClient,
  });
}

function expectNoApplyQualificationLine(stdout: string): void {
  expect(stdout.split("\n").filter((line) => line.startsWith("  qualification:"))).toEqual([]);
}

test("R1: text apply flags an experimental catalog rel after the live phase details", async () => {
  const manifestPath = writeModelRunManifest("glm-run", GLM);
  stubModelRunClient(GLM);

  const { result, stdout } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(result).toBe(0);
  expect(stdout.split("\n")[0]).toBe("unchanged modelrun/glm-run on node gpu1");
  const lines = stdout.split("\n");
  const phaseIndex = lines.findIndex((line) => line.startsWith("  phase:"));
  const pidIndex = lines.findIndex((line) => line.startsWith("  pid:"));
  const qualificationIndex = lines.indexOf(
    "  qualification: experimental (served only on an exact model pin)",
  );
  expect(phaseIndex).toBeGreaterThan(-1);
  expect(pidIndex).toBeGreaterThan(-1);
  expect(qualificationIndex).toBeGreaterThan(phaseIndex);
  expect(qualificationIndex).toBeGreaterThan(pidIndex);
});

test("R2: json apply flags a pin-degraded ModelRun without replacing existing fields", async () => {
  const manifestPath = writeModelRunManifest("gemma-run", GEMMA);
  writeOverrides([{ rel: GEMMA, action: "pin", stage: "degraded" }]);
  stubModelRunClient(GEMMA);

  const { result, stdout } = await withCapturedIo(() => runApply(["-f", manifestPath, "--json"]));

  expect(result).toBe(0);
  const parsed = parseJsonRecord(stdout);
  expect(parsed["qualificationStage"]).toBe("degraded");
  expect("action" in parsed).toBe(true);
  expect("path" in parsed).toBe(true);
  expect("status" in parsed).toBe(true);
});

test("R3: text ModelHost apply flags an applied-degraded hosted rel on the next line", async () => {
  const manifestPath = writeHostManifest(GEMMA);
  writeOverrides([{ rel: GEMMA, action: "applied", stage: "degraded" }]);
  stubStartClient();

  const { result, stdout } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(result).toBe(0);
  const lines = stdout.split("\n");
  expect(lines[0]).toBe("modelhost/mlx-host: ModelHost ready at http://127.0.0.1:8094 pid=3333");
  expect(lines[1]).toBe("  qualification: degraded (served but ranked behind healthy routes)");
});

test("R4: json ModelHost apply flags an experimental hosted rel and keeps started fields", async () => {
  const manifestPath = writeHostManifest(GLM);
  stubStartClient();

  const { result, stdout } = await withCapturedIo(() => runApply(["-f", manifestPath, "--json"]));

  expect(result).toBe(0);
  const parsed = parseJsonRecord(stdout);
  expect(parsed["qualificationStage"]).toBe("experimental");
  expect(parsed["action"]).toBe("started");
  expect(parsed["kind"]).toBe("ModelHost");
  expect(parsed["name"]).toBe("mlx-host");
  expect(parsed["pid"]).toBe(3333);
  expect(parsed["endpoint"]).toBe("http://127.0.0.1:8094");
});

test("R5: apply help documents the qualification field and line", async () => {
  const { result, stdout } = await withCapturedIo(() => runApply(["--help"]));

  expect(result).toBe(0);
  expect(stdout).toContain("qualificationStage");
  expect(stdout).toContain("qualification: <stage> (<detail>)");
});

test("G1: an unflagged unchanged ModelRun carries no text line or json qualification key", async () => {
  const manifestPath = writeModelRunManifest("plain-run", PLAIN);
  stubModelRunClient(PLAIN);

  const text = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(text.result).toBe(0);
  expect(text.stdout.split("\n")[0]).toBe("unchanged modelrun/plain-run on node gpu1");
  expectNoApplyQualificationLine(text.stdout);

  const json = await withCapturedIo(() => runApply(["-f", manifestPath, "--json"]));

  expect(json.result).toBe(0);
  expect(Object.keys(parseJsonRecord(json.stdout))).toEqual(["action", "path", "status"]);
});

test("G2: a validated pin after an applied degraded row leaves the ModelRun unflagged", async () => {
  const manifestPath = writeModelRunManifest("pin-run", GEMMA);
  writeOverrides([
    { rel: GEMMA, action: "applied", stage: "degraded" },
    { rel: GEMMA, action: "pin", stage: "validated" },
  ]);
  stubModelRunClient(GEMMA);

  const text = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(text.result).toBe(0);
  expectNoApplyQualificationLine(text.stdout);

  const json = await withCapturedIo(() => runApply(["-f", manifestPath, "--json"]));

  expect(json.result).toBe(0);
  expect("qualificationStage" in parseJsonRecord(json.stdout)).toBe(false);
});

test("G3: an admission-refused experimental ModelRun prints no qualification line", async () => {
  writeNodeRunFile("gpu1", "gpu1", 0.5);
  const manifestPath = writeModelRunManifest("refused-run", GLM, { expectedMemoryGiB: 1 });
  stubModelRunClient(GLM, "down");

  const { result, stdout, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(result).toBe(1);
  expectNoApplyQualificationLine(stdout);
  expect(stderr).toContain("apply: admission refused");
});

test("G4: an unflagged ModelHost keeps exactly the existing json keys", async () => {
  const manifestPath = writeHostManifest(PLAIN);
  stubStartClient();

  const { result, stdout } = await withCapturedIo(() => runApply(["-f", manifestPath, "--json"]));

  expect(result).toBe(0);
  expect(Object.keys(parseJsonRecord(stdout))).toEqual([
    "action",
    "kind",
    "name",
    "pid",
    "endpoint",
  ]);
});
