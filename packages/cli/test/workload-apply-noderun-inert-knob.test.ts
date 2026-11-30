import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  runApply,
} from "../src/commands/workload.js";
import { EMPTY_GLOBALS, setGlobals } from "../src/dispatcher.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-apply-noderun-inert-knob-"));
  process.env["DEV_STORAGE"] = join(tmp, "dev");
  process.env["LLAMACTL_CONFIG"] = join(tmp, "no-such-kubeconfig.yaml");
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LLAMACTL_INFRA_PACKAGES_DIR"] = join(tmp, "packages");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  mkdirSync(process.env["LLAMACTL_WORKLOADS_DIR"], { recursive: true });
  mkdirSync(process.env["LLAMACTL_INFRA_PACKAGES_DIR"], { recursive: true });
  mkdirSync(process.env["LOCAL_AI_RUNTIME_DIR"], { recursive: true });
  setGlobals(EMPTY_GLOBALS);
});

afterEach(() => {
  __resetWorkloadTestSeams();
  setGlobals(EMPTY_GLOBALS);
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

interface InfraListRow {
  pkg: string;
  versions: string[];
  active: string | null;
}

interface NodeRpcHandlers {
  infraListQuery: () => Promise<InfraListRow[]>;
  nodeFactsQuery: () => Promise<unknown>;
  infraInstallMutate: () => Promise<unknown>;
  infraActivateMutate: () => Promise<unknown>;
  infraUninstallMutate: () => Promise<unknown>;
}

function procedure(calls: { query?: () => Promise<unknown>; mutate?: () => Promise<unknown> }): {
  (): void;
  query?: () => Promise<unknown>;
  mutate?: () => Promise<unknown>;
} {
  return Object.assign((): void => undefined, calls);
}

function makeNodeClient(handlers: NodeRpcHandlers): NodeClient {
  const client = {
    infraList: procedure({ query: handlers.infraListQuery }),
    nodeFacts: procedure({ query: handlers.nodeFactsQuery }),
    infraInstall: procedure({ mutate: handlers.infraInstallMutate }),
    infraActivate: procedure({ mutate: handlers.infraActivateMutate }),
    infraUninstall: procedure({ mutate: handlers.infraUninstallMutate }),
  };
  expect(typeof client.infraList).toBe("function");
  return client as unknown as NodeClient;
}

interface SeamState {
  infraListCalls: number;
  nodeClientRequested: boolean;
  requestedNames: string[];
}

function seamNodeClient(): SeamState {
  const state: SeamState = {
    infraListCalls: 0,
    nodeClientRequested: false,
    requestedNames: [],
  };
  __setWorkloadTestSeams({
    nodeQueryTimeoutMs: 1000,
    getNodeClientByName: (name) => {
      state.nodeClientRequested = true;
      state.requestedNames.push(name);
      return makeNodeClient({
        infraListQuery: () => {
          state.infraListCalls += 1;
          return Promise.resolve([]);
        },
        nodeFactsQuery: () => Promise.reject(new Error("nodeFacts must not be queried")),
        infraInstallMutate: () => Promise.reject(new Error("infraInstall must not be called")),
        infraActivateMutate: () => Promise.reject(new Error("infraActivate must not be called")),
        infraUninstallMutate: () => Promise.reject(new Error("infraUninstall must not be called")),
      });
    },
  });
  return state;
}

function writeNodeRunManifest(options: {
  name: string;
  node: string;
  knobLines?: string[];
}): string {
  const manifestPath = join(tmp, `${options.name}.yaml`);
  writeFileSync(
    manifestPath,
    `${[
      "apiVersion: llamactl/v1",
      "kind: NodeRun",
      "metadata:",
      `  name: ${options.name}`,
      "spec:",
      `  node: ${options.node}`,
      "  infra: []",
      ...(options.knobLines ?? []).map((line) => `  ${line}`),
    ].join("\n")}\n`,
    "utf8",
  );
  return manifestPath;
}

function savedManifestPath(name: string): string {
  return join(process.env["LLAMACTL_WORKLOADS_DIR"]!, `${name}.yaml`);
}

const INERT_KNOB_WARNING =
  "NodeRun 'gpu1' sets spec.budget.memoryGiB 48 and spec.residency.safetyMarginRatio 0.5: the explicit budget overrides the computed one, so admission and the residency planner never apply safetyMarginRatio; drop spec.residency.safetyMarginRatio or spec.budget.memoryGiB";

test("B1: apply warns when an explicit budget makes safetyMarginRatio inert", async () => {
  seamNodeClient();
  const manifestPath = writeNodeRunManifest({
    name: "gpu1",
    node: "gpu1",
    knobLines: ["budget:", "  memoryGiB: 48", "residency:", "  safetyMarginRatio: 0.5"],
  });

  const { result, stdout, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(result).toBe(0);
  expect(stderr).toContain(
    "apply: warning: NodeRun 'gpu1' sets spec.budget.memoryGiB 48 and spec.residency.safetyMarginRatio 0.5: the explicit budget overrides the computed one",
  );
  expect(stdout).toContain("noderun/gpu1");
  expect(existsSync(savedManifestPath("gpu1"))).toBe(true);
});

test("B2: JSON apply output carries the inert-knob warning", async () => {
  seamNodeClient();
  const manifestPath = writeNodeRunManifest({
    name: "gpu1",
    node: "gpu1",
    knobLines: ["budget:", "  memoryGiB: 48", "residency:", "  safetyMarginRatio: 0.5"],
  });

  const { result, stdout, stderr } = await withCapturedIo(() =>
    runApply(["-f", manifestPath, "--json"]),
  );

  expect(result).toBe(0);
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  expect(parsed["warnings"]).toEqual([INERT_KNOB_WARNING]);
  for (const key of ["actions", "outcomes", "status", "path"]) {
    expect(key in parsed).toBe(true);
  }
  expect(stderr).toContain("apply: warning: ");
});

test("B3: safetyMarginRatio without an explicit budget stays silent", async () => {
  seamNodeClient();
  const manifestPath = writeNodeRunManifest({
    name: "gpu1",
    node: "gpu1",
    knobLines: ["residency:", "  safetyMarginRatio: 0.5"],
  });

  const human = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(human.result).toBe(0);
  expect(human.stderr).not.toContain("apply: warning:");

  const jsonRun = await withCapturedIo(() => runApply(["-f", manifestPath, "--json"]));

  expect(jsonRun.result).toBe(0);
  const parsed = JSON.parse(jsonRun.stdout) as Record<string, unknown>;
  expect("warnings" in parsed).toBe(false);
});

test("B4: an explicit budget without safetyMarginRatio stays silent", async () => {
  seamNodeClient();
  const manifestPath = writeNodeRunManifest({
    name: "gpu1",
    node: "gpu1",
    knobLines: ["budget:", "  memoryGiB: 48"],
  });

  const { result, stderr } = await withCapturedIo(() => runApply(["-f", manifestPath]));

  expect(result).toBe(0);
  expect(stderr).not.toContain("apply: warning:");
});
