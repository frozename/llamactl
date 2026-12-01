import { inferenceContracts, inferenceRpc } from "@llamactl/core";
import { getEngineScopeLauncher, setEngineScopeLauncher } from "@llamactl/core/engines/scope";
import {
  readModelHostStarting,
  readModelHostState,
  writeModelHostState,
} from "@llamactl/core/engines/state";
import { resolveEnv } from "@llamactl/core/env";
import { getResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { managedRuntimeMarker } from "@llamactl/core/residency/managed-runtime";
import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

import type { RunningAgent } from "../../src/server/serve.js";

import { envForTemp, makeTempRuntime } from "../../../core/test/helpers.js";
import { currentWorkerRpcHost } from "../../src/inference/procedures.js";
import { createDurableInferenceHolds } from "../../src/residency/inference-holds.js";
import { enterManagedOperatorAction } from "../../src/residency/managed-operator-control.js";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";
import { hashToken } from "../../src/server/auth.js";
import { startModelHost, stopModelHost } from "../../src/server/modelhost.js";
import { startManagedAgentServer } from "../../src/server/start-managed-agent.js";
import { ModelHostManifestSchema } from "../../src/workload/modelhost-schema.js";
import { deleteModelHost, saveModelHost } from "../../src/workload/modelhost-store.js";

const workload = "native-omlx-fixture";
const model = "fixture-model";

function makeEngine(root: string, changeArtifact: boolean): string {
  const interpreter = join(root, "venv", "bin", "python3");
  execFileSync("python3", ["-m", "venv", "--without-pip", join(root, "venv")], { timeout: 15000 });
  const lib = execFileSync(
    interpreter,
    ["-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  ).trim();
  const module = join(lib, "omlx", "cli.py");
  mkdirSync(dirname(module), { recursive: true });
  writeFileSync(join(dirname(module), "__init__.py"), "");
  writeFileSync(
    module,
    String.raw`
import argparse
import json
import os
import signal
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import TCPServer

class LoopbackServer(ThreadingHTTPServer):
    def server_bind(self):
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def service_actions(self):
        if Path(self.base, "release-listener").exists():
            self.server_close()
            Path(self.base, "listener-released").touch()
            threading.Event().wait()

class Handler(BaseHTTPRequestHandler):
    def send_json(self, status, value):
        payload = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def owner_request(self):
        if Path(self.server.base, "rotate-inference-key").exists():
            return False
        return self.headers.get("Authorization") == "Bearer " + self.server.key

    def do_GET(self):
        if self.path == "/health":
            self.send_json(200 if self.server.loaded else 503, {})
        elif not self.owner_request():
            self.send_json(401, {})
        elif self.path == "/api/status":
            self.send_json(200, {"version": "0.8.4", "active_requests": 0, "waiting_requests": 0})
        elif self.path == "/v1/models":
            self.send_json(200, {"data": [{"id": "fixture-model"}]})
        elif self.path == "/v1/models/status":
            if self.server.change_artifact:
                Path(self.server.model, "weights.safetensors").write_text("modified after launch")
            self.send_json(200, {"models": [{"id": "fixture-model", "model_path": self.server.model,
                "engine_type": "batched", "loaded": self.server.loaded, "is_loading": False}]})
        else:
            self.send_json(404, {})

    def do_POST(self):
        if not self.owner_request():
            self.send_json(401, {})
        elif self.path == "/v1/models/fixture-model/load":
            self.server.loaded = True
            Path(self.server.base, "load-witness").write_text(str(os.getpid()))
            self.send_json(200, {"status": "ok", "model_id": "fixture-model"})
        elif self.path == "/v1/models/fixture-model/unload":
            self.server.loaded = False
            Path(self.server.base, "unload-witness").write_text(str(os.getpid()))
            self.send_json(200, {"status": "ok", "model_id": "fixture-model"})
        elif self.path == "/v1/chat/completions" and self.server.loaded:
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            chunk = {"id":"fixture", "model":"fixture-model", "choices":[{"index":0,"delta":{"content":"private-worker-ok"},"finish_reason":"stop"}]}
            payload = ("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode()
            self.send_response(200)
            self.send_header("Content-Type","text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        elif self.path == "/v1/completions" and self.server.loaded:
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            self.send_json(200, {"id": "fixture-private-inference"})
        else:
            self.send_json(503, {})

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command")
    parser.add_argument("--model-dir")
    parser.add_argument("--base-path")
    parser.add_argument("--host")
    parser.add_argument("--port", type=int)
    parser.add_argument("--memory-guard-gb")
    parser.add_argument("--hf-cache", action=argparse.BooleanOptionalAction)
    parser.add_argument("--no-cache", action="store_true")
    parser.add_argument("--paged-ssd-cache-dir")
    args = parser.parse_args()
    def hold_teardown(_number, _frame):
        base = Path(args.base_path)
        if (base / "hold-stop").exists():
            (base / "stop-received").touch()
            until = time.monotonic() + 5
            while not (base / "release-stop").exists() and time.monotonic() < until:
                time.sleep(0.01)
        os._exit(0)

    signal.signal(signal.SIGTERM, hold_teardown)
    with LoopbackServer((args.host, args.port), Handler) as server:
        server.key = os.environ["OMLX_API_KEY"]
        server.loaded = False
        server.base = args.base_path
        server.model = str(Path(args.model_dir, "fixture-model"))
        server.change_artifact = ${changeArtifact ? "True" : "False"}
        Path(server.base, "boot-witness").write_text(str(os.getpid()))
        server.serve_forever(poll_interval=0.05)
`,
  );
  const binary = join(root, "venv", "bin", "omlx");
  writeFileSync(
    binary,
    `#!${interpreter}
import sys
from omlx.cli import main
if __name__ == "__main__":
    sys.exit(main())
`,
    { mode: 0o755 },
  );
  return binary;
}

const version = { major: 1, minor: 0 };

async function verifyNativeWorker(): Promise<void> {
  const claim = {
    serviceId: "fixture-worker",
    operations: [...inferenceRpc.InferenceRpcOperationSchema.options],
    deployments: [`deploy/local/${workload}`],
    models: [],
    tenants: ["fixture"],
    credentialScopeId: "fixture",
  };
  const host = currentWorkerRpcHost();
  const yes = host.catalog(claim);
  if (yes.outcome !== "catalog") throw new Error("fixture worker catalog unavailable");
  const deployment = yes.deployments.find(
    ({ deploymentId }) => deploymentId === claim.deployments[0],
  );
  if (!deployment?.deploymentEpoch) throw new Error("protected fixture not advertised");
  const id = "fixture-native-worker";
  const envelope = inferenceContracts.parseInferenceEnvelope({
    requestId: id,
    attemptId: id,
    projectId: "fixture",
    operation: "generate",
    ingressProtocol: "openai-chat",
    publicModelId: model,
    features: {
      operation: "generate",
      protocol: "openai-chat",
      stream: true,
      modalities: ["text"],
      tools: false,
      structuredOutput: false,
      session: false,
      cancellation: true,
    },
    stream: true,
    headerFingerprint: { allowlist: ["content-type"], fingerprint: "fixture" },
    deadline: Date.now() + 5000,
    credentialScopeId: "fixture",
    tenantId: "fixture",
    nativeBody: { model, stream: true, messages: [], max_tokens: 1 },
  });
  expect(
    host.submit(claim, {
      version,
      envelope,
      cancelId: id,
      target: {
        deploymentId: deployment.deploymentId,
        expectedDeploymentEpoch: deployment.deploymentEpoch,
        workerIncarnation: yes.workerIncarnation,
        catalogGeneration: yes.catalogGeneration,
      },
    }),
  ).toMatchObject({ outcome: "accepted" });
  const events = [];
  for await (const event of host.stream(claim, { attemptId: id }, AbortSignal.timeout(5000)))
    events.push(event);
  expect(JSON.stringify(events)).toContain("private-worker-ok");
  expect(events.findLast((event) => event.frame === "event")).toMatchObject({
    frame: "event",
    event: { terminal: { outcome: "completed" } },
  });
}

function availableFixtureGiB(afterLoad: boolean, loadWitness: string): number {
  return afterLoad && existsSync(loadWitness) ? 16 : 48;
}

function stopFixtureEngine(bootWitness: string | undefined): void {
  const state = readModelHostState({ name: workload }, resolveEnv());
  const pid =
    state?.pid ??
    (bootWitness !== undefined && existsSync(bootWitness)
      ? Number(readFileSync(bootWitness, "utf8"))
      : 0);
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // The launch refusal normally already reaped the fixture.
  }
}

async function expectNativeInventory(
  agent: RunningAgent,
  headers: Record<string, string>,
  modelState: "ready" | "discovered",
): Promise<void> {
  const status = new URL(`${agent.url}/trpc/residencyStatus`);
  status.searchParams.set("input", JSON.stringify({ node: "local" }));
  const response = await fetch(status, { headers, signal: AbortSignal.timeout(4000) });
  const state =
    modelState === "ready"
      ? { modelState: "loaded", servingState: "ready" }
      : { modelState: "discovered" };
  expect(await response.json()).toMatchObject({
    result: { data: { omlxNative: { workloads: [{ workload, mode: "native", ...state }] } } },
  });
}

async function expectUnboundInventory(
  agent: RunningAgent,
  headers: Record<string, string>,
): Promise<void> {
  const inventory = new URL(`${agent.url}/trpc/residencyStatus`);
  inventory.searchParams.set("input", JSON.stringify({ node: "local" }));
  const unavailable = await fetch(inventory, { headers, signal: AbortSignal.timeout(4000) });
  expect(await unavailable.json()).toMatchObject({
    result: {
      data: {
        omlxNative: {
          workloads: [
            {
              workload,
              mode: "unknown",
              modelState: "unknown",
              reason: "ManagedNativeOmlxOwnerUnavailable",
            },
          ],
        },
      },
    },
  });
}

async function verifyNativeParkCycle(
  agent: RunningAgent,
  headers: Record<string, string>,
  base: string,
  pid: number,
  setSwapUsedBytes: (bytes: number) => void,
): Promise<void> {
  const requestTransition = (action: "park" | "resume"): Promise<Response> =>
    fetch(`${agent.url}/trpc/modelHostNativeResidency`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ workload, action }),
      signal: AbortSignal.timeout(6000),
    });
  const transition = async (action: "park" | "resume"): Promise<unknown> => {
    const response = await requestTransition(action);
    const payload = (await response.json()) as { result?: { data: unknown } };
    expect({ status: response.status, detail: response.ok ? undefined : payload }).toEqual({
      status: 200,
      detail: undefined,
    });
    return payload.result?.data;
  };

  await expectNativeInventory(agent, headers, "ready");
  const witness = join(base, "unload-witness");
  const leaveProfile = enterManagedOperatorAction("local", "profile");
  if (leaveProfile === undefined) throw new Error("fixture could not enter its profile operation");
  try {
    const conflict = await requestTransition("park");
    expect(conflict.status).toBe(409);
    expect(existsSync(witness)).toBe(false);
  } finally {
    leaveProfile();
  }
  const leased = getResidencyLeaseRegistry()?.acquire(workload);
  if (leased?.ok !== true) throw new Error("native fixture could not acquire its active lease");
  try {
    expect(await transition("park")).toMatchObject({ kind: "refused", reservation: "held" });
    expect(existsSync(witness)).toBe(false);
  } finally {
    leased.lease.release();
  }
  expect(await transition("park")).toMatchObject({ kind: "parked", chargedGiB: 8 });
  expect(readFileSync(witness, "utf8")).toBe(String(pid));
  await expectNativeInventory(agent, headers, "discovered");
  expect(() => process.kill(pid, 0)).not.toThrow();
  const unset = await fetch(`${agent.url}/v1/models`, { headers });
  expect(await unset.json()).toMatchObject({ data: [] });
  const current = readModelHostState({ name: workload });
  expect(current?.pid).toBe(pid);
  if (current === null) throw new Error("parked ModelHost lost its runtime sidecar");
  const status = new URL(`${agent.url}/trpc/modelHostStatus`);
  status.searchParams.set(
    "input",
    JSON.stringify({ workload, probeOrigin: `http://127.0.0.1:${String(current.port)}` }),
  );
  const parked = await fetch(status, { headers, signal: AbortSignal.timeout(4000) });
  expect(await parked.json()).toMatchObject({ result: { data: { pid, probeParked: true } } });
  expect(await transition("park")).toMatchObject({ kind: "parked", chargedGiB: 8 });
  const loadWitness = join(base, "load-witness");
  rmSync(loadWitness);
  setSwapUsedBytes(3 * 1024 ** 3);
  try {
    expect(await transition("resume")).toEqual({
      kind: "refused",
      reason: "ManagedReservationUnavailable",
    });
    expect(existsSync(loadWitness)).toBe(false);
    await expectNativeInventory(agent, headers, "discovered");
    expect(await transition("park")).toMatchObject({ kind: "parked", chargedGiB: 8 });
  } finally {
    setSwapUsedBytes(0);
  }
  expect(await transition("resume")).toMatchObject({ kind: "loaded" });
  expect(readFileSync(loadWitness, "utf8")).toBe(String(pid));
  expect(await transition("resume")).toMatchObject({ kind: "already-loaded" });
  const ready = await fetch(`${agent.url}/v1/models`, { headers });
  expect(await ready.json()).toMatchObject({ data: [expect.objectContaining({ id: model })] });
  expect(await transition("park")).toMatchObject({ kind: "parked", chargedGiB: 8 });
}

async function verifyNativeProcessRecovery(
  agent: RunningAgent,
  headers: Record<string, string>,
  pid: number,
  blockedStopBase?: string,
  beforeExit?: () => void,
): Promise<void> {
  if (blockedStopBase !== undefined) writeFileSync(join(blockedStopBase, "hold-stop"), "");
  const stopped = fetch(`${agent.url}/trpc/managedWorkloadSetEnabled`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ workload, enabled: false }),
    signal: AbortSignal.timeout(8000),
  });
  if (blockedStopBase !== undefined) {
    try {
      const signalReceived = join(blockedStopBase, "stop-received");
      for (let i = 0; i < 200 && !existsSync(signalReceived); i++) await Bun.sleep(10);
      expect(existsSync(signalReceived)).toBe(true);
      beforeExit?.();
      const resume = await fetch(`${agent.url}/trpc/modelHostNativeResidency`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ workload, action: "resume" }),
        signal: AbortSignal.timeout(4000),
      });
      expect(resume.status).toBe(409);
    } finally {
      writeFileSync(join(blockedStopBase, "release-stop"), "");
      await stopped;
    }
  }
  const outcome = await stopped;
  const result: unknown = await outcome.json();
  expect({ status: outcome.status, result }).toMatchObject({
    status: 200,
    result: { result: { data: { action: "stopped", status: { phase: "Stopped" } } } },
  });
  expect(readModelHostState({ name: workload })).toBeNull();
  expect(() => process.kill(pid, 0)).toThrow();
  const status = new URL(`${agent.url}/trpc/residencyStatus`);
  status.searchParams.set("input", JSON.stringify({ node: "local" }));
  const readout = await fetch(status, { headers, signal: AbortSignal.timeout(6000) });
  expect(await readout.json()).toMatchObject({ result: { data: { managed: { claims: [] } } } });
}

async function verifyNativeMaintenance(
  agent: RunningAgent,
  headers: Record<string, string>,
  base: string,
  pid: number,
  stopRace: boolean,
  setSwapUsedBytes: (bytes: number) => void,
  restart: (current: RunningAgent) => Promise<RunningAgent>,
  beforeExit?: () => void,
): Promise<void> {
  await verifyNativeParkCycle(agent, headers, base, pid, setSwapUsedBytes);
  const owner = stopRace ? agent : await restart(agent);
  await verifyNativeProcessRecovery(owner, headers, pid, stopRace ? base : undefined, beforeExit);
}

function prefixReclaimFixture(base: string): () => void {
  const identities = join(base, "cache-by-identity");
  const entries = readdirSync(identities);
  expect(entries).toHaveLength(1);
  const prefix = join(identities, entries[0]!, "prefix");
  const block = `${"a".repeat(64)}.safetensors`;
  const sidecar = "e".repeat(64);
  const files = [
    [join(prefix, "a", block), "prefix block"],
    [join(prefix, "_gdn_sidecars", sidecar, block), "sidecar"],
    [join(prefix, "_boundary_snapshots", block), "boundary snapshot"],
    [join(identities, "b".repeat(64), "prefix", "a", block), "old identity"],
    [join(prefix, "block.json"), "metadata"],
    [join(prefix, "a", "weights.safetensors"), "non-prefix weights"],
  ] as const;
  for (const [file, bytes] of files) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  symlinkSync(files[3][0], join(prefix, "a", `${"a".repeat(63)}b.safetensors`));
  symlinkSync(dirname(files[3][0]), join(prefix, "b"));
  linkSync(files[3][0], join(prefix, "a", `${"a".repeat(63)}c.safetensors`));
  return (): void => {
    for (const [file, bytes] of files) expect(readFileSync(file, "utf8")).toBe(bytes);
  };
}

function prefixReclaimWitness(enabled: boolean): {
  spec: { omlxReclaimPrefixCacheOnStop?: true };
  prepare(base: string): void;
  verifyBeforeExit: () => void;
  verifyAfterStop(): void;
  restore(): void;
} {
  const logs = enabled ? spyOn(process.stderr, "write") : undefined;
  const events = (): unknown[] =>
    (logs?.mock.calls ?? []).flatMap(([text]) => {
      const line = String(text);
      return line.startsWith('{"event":"omlx_prefix_cache_reclaim",')
        ? [JSON.parse(line) as unknown]
        : [];
    });
  let verifyContents: (() => void) | undefined;
  return {
    spec: enabled ? { omlxReclaimPrefixCacheOnStop: true } : {},
    prepare(base): void {
      if (enabled) verifyContents = prefixReclaimFixture(base);
    },
    verifyBeforeExit(): void {
      expect(events()).toEqual([]);
    },
    verifyAfterStop(): void {
      if (!enabled) return;
      expect(events()).toEqual([
        expect.objectContaining({
          workload,
          phase: "stop",
          status: "completed",
          files: 2,
          bytes: 19,
        }),
      ]);
      verifyContents?.();
    },
    restore(): void {
      logs?.mockRestore();
    },
  };
}

function requireFixtureEngineScope(required: boolean | undefined): (() => void) | undefined {
  if (required !== true) return undefined;
  const previousScope = getEngineScopeLauncher();
  setEngineScopeLauncher({
    required: true,
    establishTimeoutMs: 1,
    unitSuffix: () => "fixture",
    noteFailure: () => undefined,
    resolve: () => Promise.resolve({ ok: true, systemdRunPath: "/usr/bin/false" }),
  });
  return (): void => {
    setEngineScopeLauncher(previousScope);
  };
}

async function checkNativeStartRefusal(opts: {
  requiresScope: boolean | undefined;
  changeArtifact: boolean;
  agent: RunningAgent;
  headers: Record<string, string>;
  engineDirectory: string;
  managedBase: string;
  bootWitness: string;
  loadWitness: string;
  state: ReturnType<typeof readModelHostState>;
  results: unknown[];
}): Promise<boolean> {
  if (opts.requiresScope === true) {
    expect(opts.results).toEqual([
      expect.objectContaining({
        ok: false,
        pid: null,
        error: "engine scope required (private oMLX bootstrap unsupported); refusing direct spawn",
      }),
    ]);
    expect(existsSync(opts.bootWitness)).toBe(false);
    expect(existsSync(join(opts.managedBase, "settings.json"))).toBe(false);
    expect(opts.state).toBeNull();
    const status = new URL(`${opts.agent.url}/trpc/residencyStatus`);
    status.searchParams.set("input", JSON.stringify({ node: "local" }));
    const readout = await fetch(status, {
      headers: opts.headers,
      signal: AbortSignal.timeout(4000),
    });
    expect(await readout.json()).toMatchObject({
      result: { data: { managed: { claims: [] } } },
    });
    return true;
  }
  if (!opts.changeArtifact) return false;
  expect(readFileSync(join(opts.engineDirectory, "weights.safetensors"), "utf8")).toBe(
    "modified after launch",
  );
  expect(existsSync(opts.loadWitness)).toBe(false);
  expect(opts.state).toBeNull();
  expect(opts.results).toEqual([expect.objectContaining({ ok: false })]);
  const bootPid = Number(readFileSync(opts.bootWitness, "utf8"));
  expect(Number.isSafeInteger(bootPid) && bootPid > 1).toBe(true);
  expect(() => process.kill(bootPid, 0)).toThrow();
  expect(readModelHostStarting({ name: workload }, resolveEnv())).toBeNull();
  return true;
}

function checkpointReclaimWitness(options: {
  parkCycle: boolean;
  stopRace: boolean;
  changeArtifact: boolean;
}): {
  spec: { omlxReclaimCheckpointCache?: true };
  addAlias(directory: string): void;
  verifySkipped(): void;
  verifyBoot(): void;
  verifyCycle(directory: string): void;
  restore(): void;
} {
  const { parkCycle, stopRace, changeArtifact } = options;
  const enabled = process.platform === "darwin" && ((parkCycle && !stopRace) || changeArtifact);
  const logs = enabled ? spyOn(process.stderr, "write") : undefined;
  const events = (): unknown[] =>
    (logs?.mock.calls ?? []).flatMap(([text]) => {
      const line = String(text);
      return line.startsWith('{"event":"omlx_checkpoint_cache_reclaim",')
        ? [JSON.parse(line) as unknown]
        : [];
    });
  const boot = { phase: "boot", status: "completed", files: 1, bytes: 12 };
  return {
    spec: enabled ? { omlxReclaimCheckpointCache: true } : {},
    addAlias(directory): void {
      if (enabled) symlinkSync("weights.safetensors", join(directory, "alias.safetensors"));
    },
    verifySkipped(): void {
      expect(events()).toEqual([]);
    },
    verifyBoot(): void {
      if (enabled) expect(events()).toEqual([expect.objectContaining(boot)]);
    },
    verifyCycle(directory): void {
      if (!enabled) return;
      expect(events()).toEqual([
        expect.objectContaining(boot),
        expect.objectContaining({ ...boot, phase: "resume" }),
      ]);
      expect(readFileSync(join(directory, "weights.safetensors"), "utf8")).toBe("fake weights");
    },
    restore(): void {
      logs?.mockRestore();
    },
  };
}

test.each([
  {
    name: "publishes only after authenticated load and rejects a replacement listener",
    changeArtifact: false,
    restart: false,
    parkCycle: false,
    stopRace: false,
    lowHeadroomAfterLoad: false,
  },
  {
    name: "refuses a private default target after restart without the desired manifest",
    changeArtifact: false,
    restart: true,
    parkCycle: false,
    stopRace: false,
    lowHeadroomAfterLoad: false,
  },
  {
    name: "refuses to load an artifact changed after the first owner probes",
    changeArtifact: true,
    restart: false,
    parkCycle: false,
    stopRace: false,
    lowHeadroomAfterLoad: false,
  },
  {
    name: "commits a verified load when available capacity falls after dispatch",
    changeArtifact: false,
    restart: false,
    parkCycle: false,
    stopRace: false,
    lowHeadroomAfterLoad: true,
  },
  {
    name: "parks and resumes the exact process through the managed operator surface",
    changeArtifact: false,
    restart: false,
    parkCycle: true,
    stopRace: false,
    lowHeadroomAfterLoad: false,
  },
  {
    name: "refuses a required engine scope without starting a private oMLX bootstrap",
    changeArtifact: false,
    restart: false,
    parkCycle: false,
    stopRace: false,
    lowHeadroomAfterLoad: false,
    requiresScope: true,
  },
  {
    name: "fences resume while the exact parked process is being stopped",
    changeArtifact: false,
    restart: false,
    parkCycle: true,
    stopRace: true,
    lowHeadroomAfterLoad: false,
  },
])(
  "managed native ModelHost $name",
  async ({ changeArtifact, restart, parkCycle, stopRace, lowHeadroomAfterLoad, requiresScope }) => {
    const temp = makeTempRuntime();
    const desiredDir = join(temp.devStorage, "desired");
    const managedBase = join(temp.runtimeDir, "workloads", workload, ".omlx", "managed-cache");
    const loadWitness = join(managedBase, "load-witness");
    const fixtureEnv = {
      ...envForTemp(temp),
      LLAMACTL_MODELS_DIR: temp.modelsDir,
      LLAMACTL_RUNTIME_DIR: temp.runtimeDir,
      LLAMACTL_WORKLOADS_DIR: desiredDir,
      LLAMACTL_RESIDENCY_STORE: join(temp.devStorage, "operations.sqlite"),
      LLAMACTL_UNIFIED_PROXY: "0",
      LLAMA_CPP_HOST: "127.0.0.1",
      LLAMA_CPP_PORT: "0",
    };
    const previous = Object.keys(fixtureEnv).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, fixtureEnv);
    const token = "fixture-agent-bearer";
    let running: RunningAgent | undefined;
    let bootWitness: string | undefined;
    let restoreScope: (() => void) | undefined;
    let swapUsedBytes = 0;
    const reclaim = checkpointReclaimWitness({ parkCycle, stopRace, changeArtifact });
    const prefixReclaim = prefixReclaimWitness(stopRace && process.platform === "darwin");
    try {
      const binary = makeEngine(temp.devStorage, changeArtifact);
      const directory = join(temp.modelsDir, model);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "weights.safetensors"), "fake weights");
      reclaim.addAlias(directory);
      const reservation = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response(),
      });
      const port = Number(reservation.url.port);
      process.env["LLAMA_CPP_PORT"] = String(port);
      await reservation.stop();
      const manifest = ModelHostManifestSchema.parse({
        apiVersion: "llamactl/v1",
        kind: "ModelHost",
        metadata: { name: workload },
        spec: {
          engine: "omlx",
          node: "local",
          binary,
          endpoint: { host: "127.0.0.1", port },
          hostedModels: [{ rel: model, omlx: { max_context_window: 8192, mtp_enabled: true } }],
          resources: { expectedMemoryGiB: 8 },
          omlxCacheEpoch: 0,
          omlxNativeResidency: "v0.8.4",
          ...reclaim.spec,
          ...prefixReclaim.spec,
          readiness: { path: "/api/status", expectJson: { version: "0.8.4" } },
          timeoutSeconds: 8,
        },
      });
      saveModelHost(manifest, desiredDir);
      const startAgent = (executionEnabled = true): Promise<RunningAgent> =>
        startManagedAgentServer(
          {
            bindHost: "127.0.0.1",
            port: 0,
            tokenHash: hashToken(token),
            advertiseMdns: false,
            workerRpc: {
              workerId: "local",
              settings: (): { versions: (typeof version)[]; serviceCredentials: [] } => ({
                versions: [version],
                serviceCredentials: [],
              }),
            },
            executionAdmission: executionEnabled
              ? [
                  {
                    name: "fixture-group",
                    foregroundPorts: [port],
                    backgroundPorts: [port - 1],
                    maxCompletionTokens: 8,
                    maxQueued: 4,
                    maxQueuedBytes: 4096,
                    maxQueueWaitMs: 1000,
                    starvationBoundMs: 1000,
                    maxPerPrincipal: 2,
                    foregroundConcurrency: 1,
                  },
                ]
              : [],
          },
          "local",
          {
            readCapacity: () => ({
              source: "linux-procfs",
              observedAtMs: Date.now(),
              physicalBytes: 64 * 1024 ** 3,
              availableBytes: availableFixtureGiB(lowHeadroomAfterLoad, loadWitness) * 1024 ** 3,
              scope: { kind: "host-physical" },
              pressure: "normal",
              swapUsedBytes,
            }),
            onCapacityAudit: () => undefined,
          },
        );
      running = await startAgent();
      restoreScope = requireFixtureEngineScope(requiresScope);
      const call = new URL(`${running.url}/trpc/modelHostStart`);
      call.searchParams.set("input", JSON.stringify({ workload, manifest }));
      const headers = { authorization: `Bearer ${token}` };
      const response = await fetch(call, { headers, signal: AbortSignal.timeout(12000) });
      const results = (await response.text()).split("\n").flatMap((line) => {
        if (!line.startsWith("data: {")) return [];
        const event = JSON.parse(line.slice(6)) as { type?: string; result?: unknown };
        return event.type === "done" ? [event.result] : [];
      });
      const state = readModelHostState({ name: workload }, resolveEnv());
      bootWitness = join(managedBase, "boot-witness");
      if (
        await checkNativeStartRefusal({
          requiresScope,
          changeArtifact,
          agent: running,
          headers,
          engineDirectory: directory,
          managedBase,
          bootWitness,
          loadWitness,
          state,
          results,
        })
      ) {
        reclaim.verifySkipped();
        return;
      }
      expect(results).toEqual([expect.objectContaining({ ok: true })]);
      if (!state) throw new Error("private fixture route was not recorded");
      expect(existsSync(loadWitness)).toBe(true);
      expect(readFileSync(loadWitness, "utf8")).toBe(String(state.pid));
      expect((await fetch(`http://127.0.0.1:${String(port)}/v1/models`)).status).toBe(401);
      const admitted = await fetch(`${running.url}/v1/completions`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ model, prompt: "fixture", max_tokens: 1 }),
      });
      expect({
        status: admitted.status,
        detail: admitted.ok ? undefined : await admitted.text(),
      }).toEqual({ status: 200, detail: undefined });
      expect(await admitted.json()).toEqual({ id: "fixture-private-inference" });
      const beforeRestart = await fetch(`${running.url}/v1/models`, { headers });
      expect(await beforeRestart.json()).toMatchObject({
        data: [expect.objectContaining({ id: model })],
      });

      if (parkCycle) {
        reclaim.verifyBoot();
        prefixReclaim.prepare(managedBase);
        await verifyNativeMaintenance(
          running,
          headers,
          managedBase,
          state.pid,
          stopRace,
          (bytes) => {
            swapUsedBytes = bytes;
          },
          async (agent) => {
            await agent.stop();
            running = await startAgent();
            return running;
          },
          prefixReclaim.verifyBeforeExit,
        );
        prefixReclaim.verifyAfterStop();
        reclaim.verifyCycle(directory);
        return;
      }
      await verifyNativeWorker();
      expect(readFileSync(join(managedBase, "model_settings.json"), "utf8")).toContain(
        '"mtp_enabled": true',
      );
      const settingsPath = join(managedBase, "settings.json");
      const settings = readFileSync(settingsPath, "utf8");
      writeFileSync(
        settingsPath,
        settings.replace(
          '"allow_unauthenticated_inference":false',
          '"allow_unauthenticated_inference":true',
        ),
      );
      const refused = await fetch(`${running.url}/v1/completions`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ model, prompt: "fixture", max_tokens: 1 }),
      });
      expect(refused.status).toBe(503);
      expect(await refused.text()).toContain("serving-readiness-pending");

      writeFileSync(settingsPath, settings);
      writeFileSync(join(managedBase, "release-listener"), "");
      const listenerReleased = join(managedBase, "listener-released");
      for (let i = 0; i < 100 && !existsSync(listenerReleased); i++) await Bun.sleep(10);
      expect(existsSync(listenerReleased)).toBe(true);
      process.kill(state.pid, 0);
      const replacementRequests: boolean[] = [];
      const replacement = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch(request) {
          replacementRequests.push(request.headers.has("authorization"));
          return Response.json({ id: "unexpected-model", version: "0.8.4" });
        },
      });
      try {
        if (!restart) {
          const exchanged = await fetch(`${running.url}/v1/completions`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ model, prompt: "fixture", max_tokens: 1 }),
            signal: AbortSignal.timeout(4000),
          });
          await exchanged.text();
          expect(replacementRequests).toEqual([]);
          expect(exchanged.ok).toBe(false);

          return;
        }
        await running.stop();
        running = undefined;
        expect(deleteModelHost(workload, desiredDir)).toBe(true);
        running = await startAgent();
        const list = await fetch(`${running.url}/v1/models`, { headers });
        expect(list.ok).toBe(true);
        expect(await list.json()).toMatchObject({ data: [] });
        const afterRestart = await fetch(`${running.url}/v1/completions`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ model, prompt: "fixture", max_tokens: 1 }),
          signal: AbortSignal.timeout(4000),
        });
        await afterRestart.text();
        expect(replacementRequests).toEqual([]);
        expect(afterRestart.ok).toBe(false);

        const implicitAfterRestart = await fetch(`${running.url}/v1/completions`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ prompt: "fixture", max_tokens: 1 }),
          signal: AbortSignal.timeout(4000),
        });
        expect(await implicitAfterRestart.json()).toMatchObject({
          error: { code: "managed_engine_transport_unverified" },
        });
        expect(replacementRequests).toEqual([]);
        expect(implicitAfterRestart.ok).toBe(false);

        const { omlxNativeResidency: _ownerMode, ...ordinarySpec } = manifest.spec;
        saveModelHost({ ...manifest, spec: ordinarySpec }, desiredDir);
        await expectUnboundInventory(running, headers);
        expect(replacementRequests).toEqual([]);
        await running.stop();
        running = await startAgent(false);
        await expectUnboundInventory(running, headers);
        expect(replacementRequests).toEqual([]);
      } finally {
        await replacement.stop(true);
      }
    } finally {
      reclaim.restore();
      prefixReclaim.restore();
      stopFixtureEngine(bootWitness);
      await running?.stop();
      restoreScope?.();
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
      temp.cleanup();
    }
  },
  20000,
);

test("native oMLX cannot change desired state outside an admitted owner launch", async () => {
  const temp = makeTempRuntime();
  try {
    const desiredDir = join(temp.devStorage, "desired");
    const result = await startModelHost({
      key: { name: workload },
      env: envForTemp(temp),
      runtimeDir: temp.runtimeDir,
      workloadsDir: desiredDir,
      manifest: ModelHostManifestSchema.parse({
        apiVersion: "llamactl/v1",
        kind: "ModelHost",
        metadata: { name: workload },
        spec: {
          engine: "omlx",
          node: "local",
          binary: "/usr/bin/false",
          endpoint: { host: "127.0.0.1", port: 65234 },
          hostedModels: [{ rel: model }],
          omlxCacheEpoch: 0,
          omlxNativeResidency: "v0.8.4",
        },
      }),
    });
    expect({ result, persisted: existsSync(desiredDir) }).toEqual({
      result: { ok: false, pid: null, error: "ManagedNativeOmlxOwnerUnavailable" },
      persisted: false,
    });
  } finally {
    temp.cleanup();
  }
});

test("a persisted private ModelHost cannot signal an unverified replacement PID", async () => {
  const temp = makeTempRuntime();
  const child = Bun.spawn(["/bin/sleep", "20"], { stdout: "ignore", stderr: "ignore" });
  const env = envForTemp(temp);
  const resolved = resolveEnv({ ...env, LOCAL_AI_RUNTIME_DIR: temp.runtimeDir });
  const key = { name: workload };
  try {
    writeModelHostState(
      {
        kind: "ModelHost",
        engine: "omlx",
        host: "127.0.0.1",
        port: 18733,
        pid: child.pid,
        startedAt: new Date().toISOString(),
        modelAliases: [model],
        requiresOwnerTransport: true,
      },
      key,
      resolved,
    );
    const outcome = await stopModelHost({
      key,
      env,
      runtimeDir: temp.runtimeDir,
      identity: { verifyGeneration: () => "unknown" },
    });
    expect(outcome).toMatchObject({ ok: false, error: "ManagedStopGenerationUnverified" });
    expect(() => process.kill(child.pid, 0)).not.toThrow();
    expect(readModelHostState(key, resolved)?.pid).toBe(child.pid);
  } finally {
    child.kill();
    await child.exited;
    temp.cleanup();
  }
});

test.each([
  { cache: "with prefix cache", extraArgs: [] },
  { cache: "without prefix cache", extraArgs: ["--no-cache"] },
])(
  "replacement owner serves the original private oMLX engine $cache after its launcher exits",
  async ({ extraArgs }) => {
    const temp = makeTempRuntime();
    const desiredDir = join(temp.devStorage, "desired");
    const managedBase = join(temp.runtimeDir, "workloads", workload, ".omlx", "managed-cache");
    const loadWitness = join(managedBase, "load-witness");
    const bootWitness = join(managedBase, "boot-witness");
    const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = Number(socket.url.port);
    await socket.stop();
    const operationsPath = join(temp.devStorage, "operations.sqlite");
    const fixtureEnv = {
      ...process.env,
      ...envForTemp(temp),
      LLAMACTL_MODELS_DIR: temp.modelsDir,
      LLAMACTL_RUNTIME_DIR: temp.runtimeDir,
      LLAMACTL_WORKLOADS_DIR: desiredDir,
      LLAMACTL_RESIDENCY_STORE: operationsPath,
      LLAMACTL_UNIFIED_PROXY: "0",
      LLAMA_CPP_HOST: "127.0.0.1",
      LLAMA_CPP_PORT: String(port),
    };
    const runOwner = async (
      mode: "launch" | "reattach" | "cycle",
    ): Promise<{
      ownerPid: number;
      enginePid: number;
      generations: unknown;
      catalog: unknown;
      status: number;
      completion: unknown;
      parked?: unknown;
      resumed?: unknown;
    }> => {
      const fixture = new URL("./modelhost-native-omlx-owner-process.ts", import.meta.url).pathname;
      const child = Bun.spawn([process.execPath, fixture, mode], {
        env: fixtureEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (exitCode !== 0) throw new Error(`isolated owner exited ${String(exitCode)}: ${stderr}`);
      return JSON.parse(stdout) as Awaited<ReturnType<typeof runOwner>>;
    };
    try {
      const binary = makeEngine(temp.devStorage, false);
      const modelDir = join(temp.modelsDir, model);
      mkdirSync(modelDir, { recursive: true });
      writeFileSync(join(modelDir, "weights.safetensors"), "fake weights");
      const manifest = ModelHostManifestSchema.parse({
        apiVersion: "llamactl/v1",
        kind: "ModelHost",
        metadata: { name: workload },
        spec: {
          engine: "omlx",
          node: "local",
          binary,
          endpoint: { host: "127.0.0.1", port },
          hostedModels: [{ rel: model }],
          resources: { expectedMemoryGiB: 8 },
          omlxCacheEpoch: 0,
          extraArgs,
          omlxNativeResidency: "v0.8.4",
          readiness: { path: "/api/status", expectJson: { version: "0.8.4" } },
          timeoutSeconds: 8,
        },
      });
      saveModelHost(manifest, desiredDir);
      const initial = await runOwner("launch");
      const serving = {
        catalog: { data: [expect.objectContaining({ id: model })] },
        status: 200,
        completion: { id: "fixture-private-inference" },
      };
      expect(initial).toMatchObject(serving);
      expect(readFileSync(loadWitness, "utf8")).toBe(String(initial.enginePid));
      let loadTime = statSync(loadWitness, { bigint: true }).mtimeNs;
      expect(initial.generations).toEqual([
        expect.objectContaining({ workload, kind: "ModelHost" }),
      ]);
      const checkReattachment = async (): Promise<void> => {
        const replacement = await runOwner("reattach");
        expect(replacement.ownerPid).not.toBe(initial.ownerPid);
        expect(replacement).toMatchObject({
          ...serving,
          enginePid: initial.enginePid,
          generations: initial.generations,
        });
        expect(statSync(loadWitness, { bigint: true }).mtimeNs).toBe(loadTime);
      };
      const checkRefusal = async (): Promise<void> => {
        const refused = await runOwner("reattach");
        expect(refused).toMatchObject({
          catalog: { data: [] },
          status: 503,
          enginePid: initial.enginePid,
        });
        expect(statSync(loadWitness, { bigint: true }).mtimeNs).toBe(loadTime);
      };

      await checkReattachment();
      const cycle = await runOwner("cycle");
      expect(cycle).toMatchObject({
        ...serving,
        enginePid: initial.enginePid,
        generations: initial.generations,
        parked: { kind: "parked", chargedGiB: 8 },
        resumed: { kind: "loaded" },
      });
      loadTime = statSync(loadWitness, { bigint: true }).mtimeNs;
      expect((await fetch(`http://127.0.0.1:${String(port)}/v1/models`)).status).toBe(401);
      const receiptPath = join(managedBase, "llamactl-native-owner.json");
      const originalReceipt = readFileSync(receiptPath, "utf8");
      rmSync(receiptPath);
      await checkRefusal();
      writeFileSync(receiptPath, originalReceipt, { mode: 0o600 });
      const receipt = JSON.parse(originalReceipt) as Record<string, unknown>;
      for (const invalidated of ["journal", "generation", "credential", "proof"]) {
        writeFileSync(receiptPath, JSON.stringify({ ...receipt, [invalidated]: "0".repeat(64) }));
        await checkRefusal();
      }
      writeFileSync(receiptPath, originalReceipt);

      const marker = managedRuntimeMarker(temp.runtimeDir);
      const originalMarker = marker + ".original";
      renameSync(marker, originalMarker);
      try {
        writeFileSync(marker, readFileSync(originalMarker), { mode: 0o600 });
        await checkRefusal();
      } finally {
        renameSync(originalMarker, marker);
      }
      const holds = createDurableInferenceHolds({
        path: operationsPath,
        verifyJournal: () => undefined,
      });
      const priorHold = holds.begin(workload);
      if (priorHold === undefined) throw new Error("could not stage a prior fixture hold");
      try {
        await checkRefusal();
      } finally {
        expect(priorHold.confirmCompletion()).toBe(true);
      }

      const settingsPath = join(managedBase, "settings.json");
      const settings = readFileSync(settingsPath, "utf8");
      writeFileSync(
        settingsPath,
        settings.replace(/"secret_key":"[a-f0-9]{64}"/, `"secret_key":"${"0".repeat(64)}"`),
      );
      await checkRefusal();
      writeFileSync(settingsPath, settings);
      const rotated = join(managedBase, "rotate-inference-key");
      writeFileSync(rotated, "");
      await checkRefusal();
      rmSync(rotated);

      saveModelHost({ ...manifest, spec: { ...manifest.spec, timeoutSeconds: 9 } }, desiredDir);
      await checkRefusal();
      saveModelHost(manifest, desiredDir);
      await checkReattachment();

      const profilesPath = join(managedBase, "model_profiles.json");
      writeFileSync(profilesPath, "{}");
      await checkRefusal();
      rmSync(profilesPath);
      const views = join(managedBase, "cache-models");
      const view = readdirSync(views)[0];
      if (view === undefined) throw new Error("fixture has no isolated model symlink");
      const link = join(views, view, model);
      const alternate = join(temp.modelsDir, "alternate");
      mkdirSync(alternate);
      writeFileSync(join(alternate, "weights.safetensors"), "modified weights");
      rmSync(link);
      symlinkSync(alternate, link);
      await checkRefusal();
      rmSync(link);
      symlinkSync(modelDir, link);
      await checkReattachment();

      writeFileSync(join(managedBase, "release-listener"), "");
      const released = join(managedBase, "listener-released");
      for (let i = 0; i < 100 && !existsSync(released); i++) await Bun.sleep(10);
      expect(existsSync(released)).toBe(true);
      const replacementRequests: boolean[] = [];
      const listener = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch(request) {
          replacementRequests.push(request.headers.has("authorization"));
          return Response.json({ version: "0.8.4" });
        },
      });
      try {
        await checkRefusal();
        expect(replacementRequests).toEqual([]);
      } finally {
        await listener.stop(true);
      }
    } finally {
      if (existsSync(bootWitness)) {
        const pid = Number(readFileSync(bootWitness, "utf8"));
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // The isolated owner can already have reaped a refused launch.
        }
      }
      temp.cleanup();
    }
  },
  30000,
);
