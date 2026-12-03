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

const GPU1_BUDGET_SCOPE_WARNING =
  "apply: warning: NodeRun 'gpu1-tuning' sets spec.budget but " +
  "metadata.name 'gpu1-tuning' differs from spec.node 'gpu1'";
const GPU1_RESIDENCY_SCOPE_WARNING =
  "apply: warning: NodeRun 'gpu1-tuning' sets spec.residency but " +
  "metadata.name 'gpu1-tuning' differs from spec.node 'gpu1'";
const GPU1_NAME_SCOPE_WARNING =
  "apply: warning: NodeRun 'gpu1' sets spec.residency but " +
  "metadata.name 'gpu1' differs from spec.node 'gpu2'";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-knob-scope-"));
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

test("MR1: ModelRun apply warns about a mis-scoped budget NodeRun before refusing admission", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 0.5 });
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { memoryGiB: 48 });
  const manifestPath = writeModelRunManifest();
  // Marks the first node-client call (admission reads node facts and server
  // status) on the captured stderr so the warning can be ordered against it.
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
  expect(stderr).toContain(GPU1_BUDGET_SCOPE_WARNING);
  const warningIndex = stderr.indexOf(GPU1_BUDGET_SCOPE_WARNING);
  const refusalIndex = stderr.indexOf("apply: admission refused");
  expect(warningIndex).toBeGreaterThanOrEqual(0);
  expect(refusalIndex).toBeGreaterThanOrEqual(0);
  expect(warningIndex).toBeLessThan(refusalIndex);
  // The warning precedes the first refusal line (the budget error), not only
  // the trailing `apply: admission refused` line.
  const lines = stderr.split("\n");
  const firstRefusalLine = lines.findIndex(
    (line) => line.startsWith("apply: ") && !line.startsWith("apply: warning:"),
  );
  expect(lines[firstRefusalLine]).toContain("Budget is 0.5 GiB");
  // The warning line continues past the constant, so match it by prefix.
  const warningLine = lines.findIndex((line) => line.startsWith(GPU1_BUDGET_SCOPE_WARNING));
  expect(warningLine).toBeGreaterThanOrEqual(0);
  expect(warningLine).toBeLessThan(firstRefusalLine);
  // ...and admission itself: it is written before apply touches the node client.
  const clientCallIndex = stderr.indexOf(CLIENT_CALL_MARKER);
  expect(clientCallIndex).toBeGreaterThanOrEqual(0);
  expect(warningIndex).toBeLessThan(clientCallIndex);
  expect(startCalls()).toBe(0);
});

test("MR2: ModelRun apply warns when the name-matched NodeRun is scoped to another node", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu2", { ratio: 0.5 });
  const manifestPath = writeModelRunManifest();
  stubModelRunClient();

  const { stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(stderr).toContain(GPU1_NAME_SCOPE_WARNING);
});

test("MR3: ModelRun apply prints mis-scoped NodeRun warnings in metadata.name order", async () => {
  writeNodeRunFile("z-file.yaml", "gpu1-z", "gpu1", { memoryGiB: 8 });
  writeNodeRunFile("a-file.yaml", "gpu1-a", "gpu1", { memoryGiB: 8 });
  const manifestPath = writeModelRunManifest();
  stubModelRunClient();

  const { stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  const warningA =
    "apply: warning: NodeRun 'gpu1-a' sets spec.budget but " +
    "metadata.name 'gpu1-a' differs from spec.node 'gpu1'";
  const warningZ =
    "apply: warning: NodeRun 'gpu1-z' sets spec.budget but " +
    "metadata.name 'gpu1-z' differs from spec.node 'gpu1'";
  const indexA = stderr.indexOf(warningA);
  const indexZ = stderr.indexOf(warningZ);
  expect(indexA).toBeGreaterThanOrEqual(0);
  expect(indexZ).toBeGreaterThanOrEqual(0);
  expect(indexA).toBeLessThan(indexZ);
});

test("MR4: --json keeps the mis-scoped NodeRun warning off stdout", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 0.5 });
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { memoryGiB: 48 });
  const manifestPath = writeModelRunManifest();
  stubModelRunClient();

  const {
    result: code,
    stdout,
    stderr,
  } = await withCapturedIo(() => runApply(["-f", manifestPath, "--json"]));

  expect(code).toBe(1);
  expect(stdout).not.toContain("apply: warning:");
  expect(stderr).toContain(GPU1_BUDGET_SCOPE_WARNING);
});

test("MH1: ModelHost apply warns about a mis-scoped residency NodeRun", async () => {
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { ratio: 0.5 });
  const manifestPath = writeManifest();
  const { startCalls } = stubStartClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(startCalls()).toBe(1);
  expect(stderr).toContain(GPU1_RESIDENCY_SCOPE_WARNING);
});

test("G1: a correctly scoped NodeRun prints no apply warning", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 0.5 });
  const manifestPath = writeModelRunManifest();
  stubModelRunClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(1);
  expect(stderr).not.toContain("apply: warning:");
});

test("G2: an infra-only mis-named NodeRun prints no apply warning", async () => {
  writeNodeRunFile("gpu1-infra.yaml", "gpu1-infra", "gpu1");
  const manifestPath = writeManifest();
  stubStartClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(stderr).not.toContain("apply: warning:");
});

test("G3: a mis-scoped NodeRun for another node prints no apply warning", async () => {
  writeNodeRunFile("gpu2-tuning.yaml", "gpu2-tuning", "gpu2", { memoryGiB: 48 });
  const manifestPath = writeManifest();
  stubStartClient();

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(stderr).not.toContain("apply: warning:");
});

test("G4: a disabled ModelRun stops without admission or a knob-scope warning", async () => {
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { memoryGiB: 48 });
  const manifestPath = writeModelRunManifest({ enabled: false });
  let stopCalls = 0;
  let startCalls = 0;
  let factsCalls = 0;
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        serverStatus: {
          query: () =>
            Promise.resolve({
              state: "up",
              rel: "fake-org/fake-model.gguf",
              extraArgs: [],
              pid: 3333,
              host: "127.0.0.1",
              port: 8080,
              binary: null,
              endpoint: "http://127.0.0.1:8080",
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
            startCalls++;
            throw new Error("serverStart must not be called");
          },
        },
        nodeFacts: {
          query: () => {
            factsCalls++;
            return Promise.resolve({ memBytes: 64 * 1024 ** 3 });
          },
        },
      }) as unknown as NodeClient,
  });

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(0);
  expect(stopCalls).toBe(1);
  expect(startCalls).toBe(0);
  expect(factsCalls).toBe(0);
  expect(stderr).not.toContain("apply: warning:");
});

test("G5: a gateway ModelRun prints no knob-scope warning", async () => {
  // Kills: dropping the !spec.gateway guard on the ModelRun warning.
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { memoryGiB: 48 });
  const manifestPath = writeModelRunManifest({ gateway: true });
  stubModelRunClient();

  const { stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(stderr).not.toContain("apply: warning:");
});

test("G6: a disabled ModelHost stops without a knob-scope warning", async () => {
  // Kills: dropping the spec.enabled guard on the ModelHost warning.
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { ratio: 0.5 });
  const manifestPath = writeManifest({ enabled: false });
  let stopCalls = 0;
  let startCalls = 0;
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        modelHostStop: {
          mutate: () => {
            stopCalls++;
            return Promise.resolve({ stopped: true });
          },
        },
        modelHostStart: {
          subscribe: () => {
            startCalls++;
            throw new Error("modelHostStart must not be called");
          },
        },
      }) as unknown as NodeClient,
  });

  const { stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(stopCalls).toBe(1);
  expect(startCalls).toBe(0);
  expect(stderr).not.toContain("apply: warning:");
});

test("MH2: ModelHost apply warns about a mis-scoped budget NodeRun before refusing admission", async () => {
  // Kills: moving the ModelHost warning after workloadApply.applyManifest.
  writeNodeRunFile("gpu1.yaml", "gpu1", "gpu1", { memoryGiB: 0.5 });
  writeNodeRunFile("gpu1-tuning.yaml", "gpu1-tuning", "gpu1", { memoryGiB: 48 });
  const manifestPath = writeManifest();
  // Marks the first node-client call on the captured stderr so the warning
  // can be ordered against it. A ModelHost budget refusal never queries the
  // node, so the marker also fires when admission obtains the client.
  const CLIENT_CALL_MARKER = "<first node-client call>\n";
  let markerWritten = false;
  const markClientCall = (): void => {
    if (markerWritten) return;
    markerWritten = true;
    process.stderr.write(CLIENT_CALL_MARKER);
  };
  let startCalls = 0;
  __setWorkloadTestSeams({
    getNodeClientByName: () => {
      markClientCall();
      return {
        modelHostStart: {
          subscribe: () => {
            markClientCall();
            startCalls++;
            throw new Error("modelHostStart must not be called");
          },
        },
        modelHostStatus: {
          query: () => {
            markClientCall();
            return Promise.resolve({ state: "Stopped", pid: null });
          },
        },
        nodeFacts: {
          query: () => {
            markClientCall();
            return Promise.resolve({ memBytes: 64 * 1024 ** 3 });
          },
        },
      } as unknown as NodeClient;
    },
  });

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(code).toBe(1);
  expect(startCalls).toBe(0);
  expect(stderr).toContain("Budget is 0.5 GiB");
  expect(stderr).toContain(GPU1_BUDGET_SCOPE_WARNING);
  const warningIndex = stderr.indexOf(GPU1_BUDGET_SCOPE_WARNING);
  const refusalIndex = stderr.indexOf("apply: admission refused");
  expect(refusalIndex).toBeGreaterThanOrEqual(0);
  expect(warningIndex).toBeLessThan(refusalIndex);
  // The warning precedes the first non-warning `apply: ` line (the budget
  // error), not only the trailing `apply: admission refused` line.
  const lines = stderr.split("\n");
  const firstRefusalLine = lines.findIndex(
    (line) => line.startsWith("apply: ") && !line.startsWith("apply: warning:"),
  );
  expect(lines[firstRefusalLine]).toContain("Budget is 0.5 GiB");
  // The warning line continues past the constant, so match it by prefix.
  const warningLine = lines.findIndex((line) => line.startsWith(GPU1_BUDGET_SCOPE_WARNING));
  expect(warningLine).toBeGreaterThanOrEqual(0);
  expect(warningLine).toBeLessThan(firstRefusalLine);
  // ...and admission itself: it is written before apply touches the node client.
  const clientCallIndex = stderr.indexOf(CLIENT_CALL_MARKER);
  expect(clientCallIndex).toBeGreaterThanOrEqual(0);
  expect(warningIndex).toBeLessThan(clientCallIndex);
});
