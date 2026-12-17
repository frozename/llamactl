// Part of #519: `llamactl apply -f <b> --evict <victim>` must surface a
// residency-policy eviction refusal on stderr as a dedicated
// `apply: residency policy refused: <reason>` line after the
// `apply: refusing to evict` line — never as `apply: admission refused` —
// in human and --json mode alike, with no stop or start attempted. At the
// pinned base the CLI prints only the refusal message (and an admission line
// for admission reasons only), so every residency-policy case below fails by
// assertion on the missing line.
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

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-residency-policy-refusal-"));
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  mkdirSync(process.env["LLAMACTL_WORKLOADS_DIR"], { recursive: true });
  mkdirSync(process.env["LOCAL_AI_RUNTIME_DIR"], { recursive: true });
  // The evict gates must take the cross-node residencyStatus read, which only
  // happens when this process is not an agent serving any node.
  delete process.env["LLAMACTL_NODE_NAME"];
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

function workloadsDir(): string {
  return process.env["LLAMACTL_WORKLOADS_DIR"] ?? "";
}

function writeNodeRunFile(
  knobs: { minResidencySeconds?: number; switchCooldownSeconds?: number } = {},
  opts: { memoryGiB?: number } = {},
): void {
  const hasKnobs =
    knobs.minResidencySeconds !== undefined || knobs.switchCooldownSeconds !== undefined;
  writeFileSync(
    join(workloadsDir(), "gpu1.yaml"),
    [
      "apiVersion: llamactl/v1",
      "kind: NodeRun",
      "metadata:",
      "  name: gpu1",
      "spec:",
      "  node: gpu1",
      ...(opts.memoryGiB !== undefined
        ? ["  budget:", `    memoryGiB: ${String(opts.memoryGiB)}`]
        : []),
      ...(hasKnobs
        ? [
            "  residency:",
            ...(knobs.minResidencySeconds !== undefined
              ? [`    minResidencySeconds: ${String(knobs.minResidencySeconds)}`]
              : []),
            ...(knobs.switchCooldownSeconds !== undefined
              ? [`    switchCooldownSeconds: ${String(knobs.switchCooldownSeconds)}`]
              : []),
          ]
        : []),
      "",
    ].join("\n"),
    "utf8",
  );
}

// The stored victim, on gpu1 by default so the eviction is verifiable.
function writeVictimFile(node = "gpu1", port = 8311): void {
  writeFileSync(
    join(workloadsDir(), "victim.yaml"),
    [
      "apiVersion: llamactl/v1",
      "kind: ModelRun",
      "metadata:",
      "  name: victim",
      "spec:",
      `  node: ${node}`,
      "  enabled: true",
      "  target:",
      "    kind: rel",
      "    value: fake-org/fake-model.gguf",
      "  resources:",
      "    expectedMemoryGiB: 1",
      "  endpoint:",
      "    host: 127.0.0.1",
      `    port: ${String(port)}`,
      "  restartPolicy: Always",
      "",
    ].join("\n"),
    "utf8",
  );
}

// The incoming replacement, kept out of the workloads dir so it reads as new.
function writeModelRunFile(name: string, port: number, memoryGiB: number): string {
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
      "    value: fake-org/fake-model.gguf",
      "  resources:",
      `    expectedMemoryGiB: ${String(memoryGiB)}`,
      "  endpoint:",
      "    host: 127.0.0.1",
      `    port: ${String(port)}`,
      "  restartPolicy: Always",
      "",
    ].join("\n"),
    "utf8",
  );
  return manifestPath;
}

interface EvictCallLog {
  stops: string[];
  starts: string[];
  residencyQueries: string[];
}

// The fake node client: 'victim' is up, the incoming manifest is down, and
// residencyStatus is controlled per test. The residencyStatus member does not
// exist on WorkloadClient at the pinned base, so the object is cast — the
// cases fail by assertion on the missing CLI line, never by a type error.
// With incomingUp, the incoming 'b' is instead already up and matching its
// manifest, so evictRefusalResult takes its matched-server branch.
function stubEvictClient(
  residency: () => Promise<unknown>,
  opts: { incomingUp?: boolean } = {},
): EvictCallLog {
  const log: EvictCallLog = { stops: [], starts: [], residencyQueries: [] };
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        serverStatus: {
          query: ({ workload }: { workload: string }): Promise<unknown> =>
            Promise.resolve(
              workload === "b" && opts.incomingUp === true
                ? {
                    state: "up",
                    rel: "fake-org/fake-model.gguf",
                    extraArgs: [],
                    pid: 4343,
                    host: "127.0.0.1",
                    port: 8322,
                    binary: null,
                    endpoint: "http://127.0.0.1:8322",
                  }
                : workload === "victim"
                  ? {
                      state: "up",
                      rel: "fake-org/fake-model.gguf",
                      extraArgs: [],
                      pid: 4242,
                      host: "127.0.0.1",
                      port: 8311,
                      binary: null,
                      endpoint: "http://127.0.0.1:8311",
                    }
                  : {
                      state: "down",
                      rel: null,
                      extraArgs: [],
                      pid: null,
                      host: null,
                      port: null,
                      binary: null,
                      endpoint: "http://127.0.0.1:8322",
                    },
            ),
        },
        serverStop: {
          mutate: ({ workload }: { workload: string }): Promise<{ stopped: boolean }> => {
            log.stops.push(workload);
            return Promise.resolve({ stopped: true });
          },
        },
        serverStart: {
          subscribe: (
            input: { workload: string },
            callbacks: {
              onData: (evt: unknown) => void;
              onComplete: () => void;
            },
          ): { unsubscribe: () => undefined } => {
            log.starts.push(input.workload);
            queueMicrotask(() => {
              callbacks.onData({
                type: "done",
                result: { ok: true, pid: 4343, endpoint: "http://127.0.0.1:8322" },
              });
              callbacks.onComplete();
            });
            return { unsubscribe: (): undefined => undefined };
          },
        },
        modelHostStart: {
          subscribe: (): { unsubscribe: () => undefined } => ({
            unsubscribe: (): undefined => undefined,
          }),
        },
        modelHostStop: {
          mutate: (): Promise<{ stopped: boolean }> => Promise.resolve({ stopped: true }),
        },
        modelHostStatus: {
          query: (): Promise<{ state: string; pid: null }> =>
            Promise.resolve({ state: "Stopped", pid: null }),
        },
        rpcServerStart: {
          subscribe: (): { unsubscribe: () => undefined } => ({
            unsubscribe: (): undefined => undefined,
          }),
        },
        rpcServerStop: {
          mutate: (): Promise<{ stopped: boolean }> => Promise.resolve({ stopped: true }),
        },
        rpcServerDoctor: {
          query: (): Promise<{ ok: boolean; path: string; llamaCppBin: string }> =>
            Promise.resolve({ ok: true, path: "", llamaCppBin: "" }),
        },
        nodeFacts: {
          query: (): Promise<{ memBytes: number }> => Promise.resolve({ memBytes: 64 * 1024 ** 3 }),
        },
        residencyStatus: {
          query: (input: { node: string }): Promise<unknown> => {
            log.residencyQueries.push(input.node);
            return residency();
          },
        },
      }) as unknown as NodeClient,
  });
  return log;
}

// The victim-node residencyStatus payload the evict gates consume: its
// serving-process lifecycle section in the public projection.
function lifecyclePayload(
  rows: readonly { model: string; state: string; updatedAtMs: number }[],
): unknown {
  return {
    node: "gpu1",
    lifecycle: {
      status: "available",
      scope: "serving-process",
      workloads: rows.map((row) => ({
        model: row.model,
        group: null,
        state: row.state,
        occupying: row.state === "ready",
        version: 4,
        updatedAtMs: row.updatedAtMs,
      })),
      exclusiveViolations: [],
    },
  };
}

function policyRefusedLine(reason: string): string {
  return `apply: residency policy refused: ${reason}\n`;
}

test("R1: a rejected victim-node read refuses EvictMinResidencyUnknown before any teardown", async () => {
  writeNodeRunFile({ minResidencySeconds: 3600 });
  writeVictimFile();
  const bPath = writeModelRunFile("b", 8322, 1);
  const log = stubEvictClient(() => Promise.reject(new Error("agent offline")));

  const { result: code, stderr } = await withCapturedIo(() =>
    runApply(["-f", bPath, "--evict", "victim"]),
  );

  expect(code).toBe(1);
  expect(stderr).toContain("apply: refusing to evict 'victim'");
  const policyLine = policyRefusedLine("EvictMinResidencyUnknown");
  expect(stderr).toContain(policyLine);
  expect(stderr.indexOf(policyLine)).toBeGreaterThan(
    stderr.indexOf("apply: refusing to evict 'victim'"),
  );
  expect(stderr).not.toContain("apply: admission refused");
  expect(log.stops).toEqual([]);
  expect(log.starts).toEqual([]);
});

test("R2: a young ready lifecycle row refuses EvictMinResidency before any teardown", async () => {
  writeNodeRunFile({ minResidencySeconds: 3600 });
  writeVictimFile();
  const bPath = writeModelRunFile("b", 8322, 1);
  const log = stubEvictClient(() =>
    Promise.resolve(
      lifecyclePayload([{ model: "victim", state: "ready", updatedAtMs: Date.now() - 10_000 }]),
    ),
  );

  const { result: code, stderr } = await withCapturedIo(() =>
    runApply(["-f", bPath, "--evict", "victim"]),
  );

  expect(code).toBe(1);
  expect(stderr).toContain("apply: refusing to evict 'victim'");
  expect(stderr).toContain(policyRefusedLine("EvictMinResidency"));
  expect(stderr).not.toContain("apply: admission refused");
  expect(log.stops).toEqual([]);
  expect(log.starts).toEqual([]);
});

test("R3: a rejected victim-node read refuses EvictCooldownUnknown under cooldown alone", async () => {
  writeNodeRunFile({ switchCooldownSeconds: 3600 });
  writeVictimFile();
  const bPath = writeModelRunFile("b", 8322, 1);
  const log = stubEvictClient(() => Promise.reject(new Error("agent offline")));

  const { result: code, stderr } = await withCapturedIo(() =>
    runApply(["-f", bPath, "--evict", "victim"]),
  );

  expect(code).toBe(1);
  expect(stderr).toContain("apply: refusing to evict 'victim'");
  expect(stderr).toContain(policyRefusedLine("EvictCooldownUnknown"));
  expect(stderr).not.toContain("apply: admission refused");
  expect(log.stops).toEqual([]);
  expect(log.starts).toEqual([]);
});

test("R4: a recent last switch refuses EvictCooldown under cooldown alone", async () => {
  writeNodeRunFile({ switchCooldownSeconds: 3600 });
  writeVictimFile();
  const bPath = writeModelRunFile("b", 8322, 1);
  const log = stubEvictClient(() =>
    Promise.resolve({
      node: "gpu1",
      switchGates: { status: "available", lastSwitchAtMs: Date.now() - 10_000 },
    }),
  );

  const { result: code, stderr } = await withCapturedIo(() =>
    runApply(["-f", bPath, "--evict", "victim"]),
  );

  expect(code).toBe(1);
  expect(stderr).toContain("apply: refusing to evict 'victim'");
  expect(stderr).toContain(policyRefusedLine("EvictCooldown"));
  expect(stderr).not.toContain("apply: admission refused");
  expect(log.stops).toEqual([]);
  expect(log.starts).toEqual([]);
});

test("R5: --json keeps the residency-policy refusal line off stdout", async () => {
  writeNodeRunFile({ minResidencySeconds: 3600 });
  writeVictimFile();
  const bPath = writeModelRunFile("b", 8322, 1);
  const log = stubEvictClient(() => Promise.reject(new Error("agent offline")));

  const {
    result: code,
    stdout,
    stderr,
  } = await withCapturedIo(() => runApply(["-f", bPath, "--evict", "victim", "--json"]));

  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain(policyRefusedLine("EvictMinResidencyUnknown"));
  expect(log.stops).toEqual([]);
  expect(log.starts).toEqual([]);
});

test("R6: a matched running server names the policy reason from its EvictRefused condition", async () => {
  writeNodeRunFile({ minResidencySeconds: 3600 });
  writeVictimFile();
  const bPath = writeModelRunFile("b", 8322, 1);
  const log = stubEvictClient(() => Promise.reject(new Error("agent offline")), {
    incomingUp: true,
  });

  const { result: code, stderr } = await withCapturedIo(() =>
    runApply(["-f", bPath, "--evict", "victim"]),
  );

  expect(code).toBe(1);
  expect(stderr).toContain("apply: refusing to evict 'victim'");
  const policyLine = policyRefusedLine("EvictMinResidencyUnknown");
  expect(stderr).toContain(policyLine);
  expect(stderr.indexOf(policyLine)).toBeGreaterThan(
    stderr.indexOf("apply: refusing to evict 'victim'"),
  );
  expect(stderr).not.toContain("apply: admission refused");
  expect(log.stops).toEqual([]);
  expect(log.starts).toEqual([]);
});

// Guards: these pass at the base and must keep passing once the fix lands.

test("G1: a non-policy evict refusal prints no residency-policy line", async () => {
  writeNodeRunFile({ minResidencySeconds: 3600 });
  writeVictimFile("gpu2");
  const bPath = writeModelRunFile("b", 8322, 1);
  const log = stubEvictClient(() =>
    Promise.resolve(
      lifecyclePayload([{ model: "victim", state: "ready", updatedAtMs: Date.now() - 10_000 }]),
    ),
  );

  const { result: code, stderr } = await withCapturedIo(() =>
    runApply(["-f", bPath, "--evict", "victim"]),
  );

  expect(code).toBe(1);
  expect(stderr).toContain("apply: refusing to evict 'victim'");
  expect(stderr).not.toContain("residency policy refused");
  expect(log.stops).toEqual([]);
  expect(log.starts).toEqual([]);
});

test("G2: a budget refusal keeps its existing admission-refused line", async () => {
  writeNodeRunFile({}, { memoryGiB: 1 });
  const bPath = writeModelRunFile("b", 8322, 8);
  stubEvictClient(() => Promise.reject(new Error("residencyStatus must not be queried")));

  const { result: code, stderr } = await withCapturedIo(() => runApply(["-f", bPath]));

  expect(code).toBe(1);
  expect(stderr).toContain("apply: admission refused: BudgetExceeded");
  expect(stderr).not.toContain("residency policy refused");
});
