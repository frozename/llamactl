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

let tmp = "";
const originalEnv = { ...process.env };

function inertWarning(name: string, memoryGiB: number, ratio: number): string {
  return (
    `apply: warning: NodeRun '${name}' sets spec.budget.memoryGiB ${String(memoryGiB)} ` +
    `and spec.residency.safetyMarginRatio ${String(ratio)}: the explicit budget overrides the computed one`
  );
}

const GPU1_KNOB_SCOPE_WARNING =
  "apply: warning: NodeRun 'gpu1' sets spec.budget and spec.residency but " +
  "metadata.name 'gpu1' differs from spec.node 'gpu2'";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-inert-knob-"));
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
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

function writeManifest(options?: { enabled?: boolean }): string {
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
      `  enabled: ${String(options?.enabled ?? true)}`,
      "  node: gpu1",
      "  engine: omlx",
      `  binary: ${binary}`,
      "  resources:",
      "    expectedMemoryGiB: 1",
      "  endpoint:",
      "    host: 127.0.0.1",
      "    port: 8094",
      "  hostedModels:",
      "    - rel: mlx-community/Qwen3-8B-MLX-4bit",
      "  extraArgs: []",
      "  timeoutSeconds: 60",
      "",
    ].join("\n"),
    "utf8",
  );
  return manifestPath;
}

function writeModelRunManifest(options?: { enabled?: boolean; gateway?: boolean }): string {
  const manifestPath = join(tmp, "gemma-qa.yaml");
  writeFileSync(
    manifestPath,
    [
      "apiVersion: llamactl/v1",
      "kind: ModelRun",
      "metadata:",
      "  name: gemma-qa",
      "spec:",
      "  node: gpu1",
      `  enabled: ${String(options?.enabled ?? true)}`,
      ...(options?.gateway === true ? ["  gateway: true"] : []),
      "  target:",
      "    kind: rel",
      "    value: fake-org/fake-model.gguf",
      "  resources:",
      "    expectedMemoryGiB: 1",
      "  restartPolicy: Always",
      "",
    ].join("\n"),
    "utf8",
  );
  return manifestPath;
}

function writeNodeRunFile(
  fileName: string,
  name: string,
  node: string,
  opts: { memoryGiB?: number; ratio?: number } = {},
): void {
  writeFileSync(
    join(process.env["LLAMACTL_WORKLOADS_DIR"]!, fileName),
    [
      "apiVersion: llamactl/v1",
      "kind: NodeRun",
      "metadata:",
      `  name: ${name}`,
      "spec:",
      `  node: ${node}`,
      ...(opts.memoryGiB !== undefined
        ? ["  budget:", `    memoryGiB: ${String(opts.memoryGiB)}`]
        : []),
      ...(opts.ratio !== undefined
        ? ["  residency:", `    safetyMarginRatio: ${String(opts.ratio)}`]
        : []),
      "",
    ].join("\n"),
    "utf8",
  );
}

function stubStartClient(
  onStart?: () => void,
  nodeMemBytes: number | "reject" = 64 * 1024 ** 3,
): { startCalls: () => number } {
  let calls = 0;
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        modelHostStart: {
          subscribe: (
            _input: unknown,
            cb: { onData: (evt: unknown) => void; onComplete: () => void },
          ) => {
            calls++;
            onStart?.();
            queueMicrotask(() => {
              cb.onData({ type: "done", result: { ok: true, pid: 3333, state: "Running" } });
              cb.onComplete();
            });
            return { unsubscribe: (): void => undefined };
          },
        },
        modelHostStatus: {
          // eslint-disable-next-line @typescript-eslint/require-await -- Async signature mirrors the command or client interface.
          query: async () => ({ state: "Running", pid: 3333 }),
        },
        nodeFacts: {
          query: () =>
            nodeMemBytes === "reject"
              ? Promise.reject(new Error("node unreachable"))
              : Promise.resolve({ memBytes: nodeMemBytes }),
        },
      }) as unknown as NodeClient,
  });
  return { startCalls: () => calls };
}

function stubModelRunClient(onClientCall?: () => void): { startCalls: () => number } {
  let calls = 0;
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        serverStatus: {
          query: () => {
            onClientCall?.();
            return Promise.resolve({
              state: "down",
              rel: null,
              extraArgs: [],
              pid: null,
              endpoint: null,
            });
          },
        },
        serverStart: {
          subscribe: () => {
            calls++;
            throw new Error("serverStart must not be called");
          },
        },
        nodeFacts: {
          query: () => {
            onClientCall?.();
            return Promise.resolve({ memBytes: 64 * 1024 ** 3 });
          },
        },
      }) as unknown as NodeClient,
  });
  return { startCalls: () => calls };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let offset = 0;
  for (;;) {
    const index = haystack.indexOf(needle, offset);
    if (index === -1) return count;
    count++;
    offset = index + needle.length;
  }
}

test("I1: ModelRun apply prints the inert-knob warning before admission refuses the budget", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 0.5, ratio: 0.5 });
  const manifestPath = writeModelRunManifest();
  const CLIENT_CALL_MARKER = "<first node-client call>\n";
  let markerWritten = false;
  const { startCalls } = stubModelRunClient(() => {
    if (markerWritten) return;
    markerWritten = true;
    process.stderr.write(CLIENT_CALL_MARKER);
  });

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(1);
  expect(stderr).toContain("Budget is 0.5 GiB");
  const warning = inertWarning("gpu1", 0.5, 0.5);
  expect(stderr).toContain(warning);
  const warningIndex = stderr.indexOf(warning);
  const lines = stderr.split("\n");
  const firstRefusalLine = lines.findIndex(
    (line) => line.startsWith("apply: ") && !line.startsWith("apply: warning:"),
  );
  expect(firstRefusalLine).toBeGreaterThanOrEqual(0);
  expect(lines[firstRefusalLine]).toContain("Budget is 0.5 GiB");
  const warningLine = lines.findIndex((line) => line.startsWith(warning));
  expect(warningLine).toBeGreaterThanOrEqual(0);
  expect(warningLine).toBeLessThan(firstRefusalLine);
  const clientCallIndex = stderr.indexOf(CLIENT_CALL_MARKER);
  expect(clientCallIndex).toBeGreaterThanOrEqual(0);
  expect(warningIndex).toBeLessThan(clientCallIndex);
  expect(startCalls()).toBe(0);
});

test("I2: ModelHost apply prints the inert-knob warning and still starts", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 48, ratio: 0.5 });
  const manifestPath = writeManifest();
  const { startCalls } = stubStartClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(startCalls()).toBe(1);
  expect(stderr).toContain(inertWarning("gpu1", 48, 0.5));
});

test("I3: --json keeps the inert-knob warning off stdout", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 0.5, ratio: 0.5 });
  const manifestPath = writeModelRunManifest();
  stubModelRunClient();

  const {
    result: code,
    stdout,
    stderr,
  } = await withCapturedIo(() => runApply(["-f", manifestPath, "--json"]));

  expect(code).toBe(1);
  expect(stdout).not.toContain("apply: warning:");
  expect(stderr).toContain(inertWarning("gpu1", 0.5, 0.5));
});

test("I4: a mis-scoped name-selected NodeRun prints the scope warning before the inert warning", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu2", { memoryGiB: 48, ratio: 0.5 });
  const manifestPath = writeModelRunManifest();
  stubModelRunClient();

  const { stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  const inert = inertWarning("gpu1", 48, 0.5);
  expect(stderr).toContain(GPU1_KNOB_SCOPE_WARNING);
  expect(stderr).toContain(inert);
  const scopeIndex = stderr.indexOf(GPU1_KNOB_SCOPE_WARNING);
  const inertIndex = stderr.indexOf(inert);
  expect(scopeIndex).toBeLessThan(inertIndex);
  expect(countOccurrences(stderr, GPU1_KNOB_SCOPE_WARNING)).toBe(1);
  expect(countOccurrences(stderr, inert)).toBe(1);
});

test("G1: a ratio-only NodeRun prints no safetyMarginRatio warning line", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { ratio: 0.5 });
  const manifestPath = writeManifest();
  stubStartClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  const warningLines = stderr
    .split("\n")
    .filter((line) => line.startsWith("apply: warning:") && line.includes("safetyMarginRatio"));
  expect(warningLines).toEqual([]);
});

test("G2: an inert NodeRun not selected by name prints only the knob-scope warning", async () => {
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { memoryGiB: 48, ratio: 0.5 });
  const manifestPath = writeManifest();
  stubStartClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(stderr).toContain(
    "apply: warning: NodeRun 'gpu1-tuning' sets spec.budget and spec.residency but " +
      "metadata.name 'gpu1-tuning' differs from spec.node 'gpu1'",
  );
  expect(stderr).not.toContain(inertWarning("gpu1-tuning", 48, 0.5));
});

test("G3: an inert NodeRun for another node prints no apply warning", async () => {
  writeNodeRunFile("gpu2.yaml", "gpu2", "gpu2", { memoryGiB: 48, ratio: 0.5 });
  const manifestPath = writeManifest();
  stubStartClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(stderr).not.toContain("apply: warning:");
});

test("G4: a disabled ModelRun prints no inert-knob warning", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 48, ratio: 0.5 });
  const manifestPath = writeModelRunManifest({ enabled: false });
  let stopCalls = 0;
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        serverStatus: {
          query: () =>
            Promise.resolve({
              state: "down",
              rel: null,
              extraArgs: [],
              pid: null,
              endpoint: null,
            }),
        },
        serverStop: {
          mutate: () => {
            stopCalls++;
            return Promise.resolve({ stopped: true });
          },
        },
        serverStart: {
          subscribe: () => {
            throw new Error("serverStart must not be called");
          },
        },
      }) as unknown as NodeClient,
  });

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(stopCalls).toBe(0);
  expect(stderr).not.toContain(inertWarning("gpu1", 48, 0.5));
});

test("G5: a gateway ModelRun prints no inert-knob warning", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 48, ratio: 0.5 });
  const manifestPath = writeModelRunManifest({ gateway: true });
  stubModelRunClient();

  const { stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(stderr).not.toContain(inertWarning("gpu1", 48, 0.5));
});

function writeSelectedAndNeighbourInertNodeRuns(selectedMemoryGiB: number): void {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: selectedMemoryGiB, ratio: 0.5 });
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { memoryGiB: 40, ratio: 0.3 });
  writeNodeRunFile("gpu2.yaml", "gpu2", "gpu2", { memoryGiB: 32, ratio: 0.25 });
}

function expectOnlySelectedInertWarning(stderr: string, selectedMemoryGiB: number): void {
  expect(countOccurrences(stderr, inertWarning("gpu1", selectedMemoryGiB, 0.5))).toBe(1);
  expect(stderr).not.toContain(inertWarning("gpu1-tuning", 40, 0.3));
  expect(stderr).not.toContain(inertWarning("gpu2", 32, 0.25));
}

test("G6: ModelRun apply prints only the name-selected NodeRun's inert warning beside other inert NodeRuns", async () => {
  writeSelectedAndNeighbourInertNodeRuns(0.5);
  const manifestPath = writeModelRunManifest();
  stubModelRunClient();

  const { stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expectOnlySelectedInertWarning(stderr, 0.5);
});

test("G7: ModelHost apply prints only the name-selected NodeRun's inert warning beside other inert NodeRuns", async () => {
  writeSelectedAndNeighbourInertNodeRuns(48);
  const manifestPath = writeManifest();
  const { startCalls } = stubStartClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(startCalls()).toBe(1);
  expectOnlySelectedInertWarning(stderr, 48);
});
