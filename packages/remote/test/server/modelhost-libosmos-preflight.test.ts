// RED pins for #557: the libosmos model-file preflight must run before a
// start saves drifted desired state or reaps the healthy prior host.

import type { spawn as nodeSpawn } from "node:child_process";

import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  modelhostStateFile,
  readModelHostState,
  writeModelHostStarting,
} from "../../../core/src/engines/state.js";
import { resolveEnv } from "../../../core/src/env.js";
import { isProcessAlive } from "../../../core/src/pidIdentity.js";
import { reapFakeProcesses } from "../../../core/test/fake-process-reaper.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";
import {
  startModelHost,
  type StartModelHostOptions,
  type StartModelHostResult,
  stopModelHost,
  type StopModelHostResult,
} from "../../src/server/modelhost.js";
import { listModelHosts, loadModelHostByName } from "../../src/workload/modelhost-store.js";

const REL =
  "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
const REL2 = "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_S/present.gguf";
const MISSING = "DeepSeek-V4.1-Flash-1017-GGUF/UD-IQ1_S/absent.gguf";

const fakeOsmsApi = join(import.meta.dir, "..", "fixtures", "fake-osmos-api.ts");
const spawnedPids = new Set<number>();

let tmp = "";
let binDir = "";
let runtimeDir = "";

function manifest(
  name: string,
  rel: string,
  port: number,
  extraArgs: string[] = ["--max-context", "65536"],
): Record<string, unknown> {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: { name },
    spec: {
      engine: "libosmos",
      node: "local",
      binary: join(binDir, "osmos-api"),
      endpoint: { host: "127.0.0.1", port },
      hostedModels: [{ rel }],
      extraArgs,
      restartPolicy: "Never",
      timeoutSeconds: 30,
    },
  };
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = probe.port!;
  await probe.stop();
  return port;
}

function writeModel(modelsDir: string, rel: string): void {
  const path = join(modelsDir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

interface CaseContext {
  modelsDir: string;
  workloadsDir: string;
  port: number;
  env: NodeJS.ProcessEnv;
}

async function setupCase(name: string): Promise<CaseContext> {
  const modelsDir = join(tmp, `models-${name}`);
  const workloadsDir = join(tmp, `workloads-${name}`);
  writeModel(modelsDir, REL);
  const port = await freePort();
  return {
    modelsDir,
    workloadsDir,
    port,
    env: { ...process.env, LLAMACTL_MODELS_DIR: modelsDir },
  };
}

async function startHost(options: StartModelHostOptions): Promise<StartModelHostResult> {
  const result: StartModelHostResult = await startModelHost(options).catch((e: unknown) => ({
    ok: false,
    pid: null,
    error: String(e),
  }));
  if (result.pid !== null) spawnedPids.add(result.pid);
  if (typeof result.spawnedPid === "number") spawnedPids.add(result.spawnedPid);
  return result;
}

async function stopHost(name: string): Promise<StopModelHostResult> {
  return await stopModelHost({ key: { name }, runtimeDir }).catch((e: unknown) => ({
    ok: false,
    pid: null,
    error: String(e),
  }));
}

async function waitDead(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  expect(isProcessAlive(pid)).toBe(false);
}

function missingModelError(rel: string): string {
  return `libosmos requires an existing model file: ${rel}`;
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-modelhost-libosmos-preflight-"));
  binDir = join(tmp, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "osmos-api"),
    `#!/bin/bash\nexec -a osmos-api "${process.execPath}" "${fakeOsmsApi}" "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(binDir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  runtimeDir = join(tmp, "runtime");
});

afterAll(async () => {
  const survivors = await reapFakeProcesses({ scratch: tmp, pids: [...spawnedPids] });
  rmSync(tmp, { recursive: true, force: true });
  expect(survivors).toEqual([]);
});

test("R1: a missing model refuses before save and spawn", async () => {
  const name = "libosmos-pf-r1";
  const ctx = await setupCase(name);
  const spawn = mock((_binary: string, _args: readonly string[]) => ({ pid: 4321 }) as const);

  const result = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: manifest(name, MISSING, ctx.port),
    spawn: spawn as unknown as typeof nodeSpawn,
    probeReady: () => Promise.resolve({ ready: true, modelIds: ["x"] }),
  });

  expect(result.ok).toBe(false);
  expect(result.error).toBe(missingModelError(MISSING));
  expect(listModelHosts(ctx.workloadsDir)).toEqual([]);
  expect(spawn).not.toHaveBeenCalled();
});

test("R2: drift to a missing model leaves the prior host and desired state intact", async () => {
  const name = "libosmos-pf-r2";
  const ctx = await setupCase(name);

  const started = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: manifest(name, REL, ctx.port),
  });
  expect(started.ok).toBe(true);
  if (started.pid === null) throw new Error("startModelHost returned no pid");
  const pid = started.pid;
  expect(isProcessAlive(pid)).toBe(true);

  const drifted = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: manifest(name, MISSING, ctx.port),
  });

  expect(drifted.ok).toBe(false);
  expect(drifted.error).toBe(missingModelError(MISSING));
  expect(isProcessAlive(pid)).toBe(true);
  expect(readModelHostState({ name }, resolveEnv({ LOCAL_AI_RUNTIME_DIR: runtimeDir }))?.pid).toBe(
    pid,
  );
  expect(loadModelHostByName(name, ctx.workloadsDir).spec.hostedModels[0]?.rel).toBe(REL);
  const osmosJson = JSON.parse(
    readFileSync(join(runtimeDir, "workloads", name, ".osmos", "osmos.json"), "utf8"),
  ) as { model?: unknown };
  expect(osmosJson.model).toBe(join(ctx.modelsDir, REL));

  const stopped = await stopHost(name);
  expect(stopped.ok).toBe(true);
  await waitDead(pid);
}, 60_000);

test("R3: drift to a present model still replaces the prior host", async () => {
  const name = "libosmos-pf-r3";
  const ctx = await setupCase(name);
  writeModel(ctx.modelsDir, REL2);

  const started = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: manifest(name, REL, ctx.port),
  });
  expect(started.ok).toBe(true);
  if (started.pid === null) throw new Error("startModelHost returned no pid");
  const firstPid = started.pid;

  const replaced = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: manifest(name, REL2, ctx.port),
  });

  expect(replaced.ok).toBe(true);
  expect(replaced.pid).not.toBe(firstPid);
  if (replaced.pid === null) throw new Error("replacement start returned no pid");
  const secondPid = replaced.pid;
  await waitDead(firstPid);

  const stopped = await stopHost(name);
  expect(stopped.ok).toBe(true);
  await waitDead(secondPid);
}, 60_000);

test("R4: an unchanged manifest is adopted without requiring the model file again", async () => {
  const name = "libosmos-pf-r4";
  const ctx = await setupCase(name);
  const hostManifest = manifest(name, REL, ctx.port);

  const started = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: hostManifest,
  });
  expect(started.ok).toBe(true);
  if (started.pid === null) throw new Error("startModelHost returned no pid");
  const pid = started.pid;

  unlinkSync(join(ctx.modelsDir, REL));
  const adopted = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: hostManifest,
  });

  expect(adopted.ok).toBe(true);
  expect(adopted.pid).toBe(pid);
  expect(adopted.adopted).toBe(true);
  expect(isProcessAlive(pid)).toBe(true);

  const stopped = await stopHost(name);
  expect(stopped.ok).toBe(true);
  await waitDead(pid);
}, 60_000);

test("R4b: an unchanged-spec starting record is adopted without requiring the model file", async () => {
  const name = "libosmos-pf-r4b";
  const ctx = await setupCase(name);
  const hostManifest = manifest(name, REL, ctx.port);
  const resolved = resolveEnv({ LOCAL_AI_RUNTIME_DIR: runtimeDir });

  const started = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: hostManifest,
  });
  expect(started.ok).toBe(true);
  if (started.pid === null) throw new Error("startModelHost returned no pid");
  const pid = started.pid;

  // Recast the ready host as a still-starting one: a starting record carrying
  // the current spec hash and no state sidecar.
  const state = readModelHostState({ name }, resolved);
  if (state?.specHash === undefined) throw new Error("ready host recorded no spec hash");
  writeModelHostStarting(
    {
      kind: "ModelHostStarting",
      engine: state.engine,
      pid: state.pid,
      startedAt: state.startedAt,
      specHash: state.specHash,
      ...(state.binaryNames !== undefined ? { binaryNames: state.binaryNames } : {}),
    },
    { name },
    resolved,
  );
  unlinkSync(modelhostStateFile(resolved, { name }));
  expect(readModelHostState({ name }, resolved)).toBeNull();

  unlinkSync(join(ctx.modelsDir, REL));
  const adopted = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: hostManifest,
  });

  expect(adopted.error).not.toBe(missingModelError(REL));
  expect(adopted.ok).toBe(true);
  expect(adopted.pid).toBe(pid);
  expect(adopted.adopted).toBe(true);
  expect(isProcessAlive(pid)).toBe(true);

  const stopped = await stopHost(name);
  expect(stopped.ok).toBe(true);
  await waitDead(pid);
}, 60_000);

test("R5: a forced restart is gated by the model preflight", async () => {
  const name = "libosmos-pf-r5";
  const ctx = await setupCase(name);
  const hostManifest = manifest(name, REL, ctx.port);

  const started = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: hostManifest,
  });
  expect(started.ok).toBe(true);
  if (started.pid === null) throw new Error("startModelHost returned no pid");
  const pid = started.pid;

  unlinkSync(join(ctx.modelsDir, REL));
  const restarted = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: hostManifest,
    restart: true,
  });

  expect(restarted.ok).toBe(false);
  expect(restarted.error).toBe(missingModelError(REL));
  expect(isProcessAlive(pid)).toBe(true);
  expect(readModelHostState({ name }, resolveEnv({ LOCAL_AI_RUNTIME_DIR: runtimeDir }))?.pid).toBe(
    pid,
  );

  writeFileSync(join(ctx.modelsDir, REL), "");
  const stopped = await stopHost(name);
  expect(stopped.ok).toBe(true);
  await waitDead(pid);
}, 60_000);

test("R6: drift to a missing --picks asset leaves the prior host and desired state intact", async () => {
  const name = "libosmos-pf-r6";
  const ctx = await setupCase(name);

  const started = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: manifest(name, REL, ctx.port),
  });
  expect(started.ok).toBe(true);
  if (started.pid === null) throw new Error("startModelHost returned no pid");
  const pid = started.pid;
  expect(isProcessAlive(pid)).toBe(true);

  const drifted = await startHost({
    key: { name },
    runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: manifest(name, REL, ctx.port, ["--max-context", "65536", "--picks", "absent.picks"]),
  });

  expect(drifted.ok).toBe(false);
  expect(drifted.error).toBe("libosmos requires an existing --picks path: absent.picks");
  expect(isProcessAlive(pid)).toBe(true);
  expect(readModelHostState({ name }, resolveEnv({ LOCAL_AI_RUNTIME_DIR: runtimeDir }))?.pid).toBe(
    pid,
  );
  expect(loadModelHostByName(name, ctx.workloadsDir).spec.extraArgs).toEqual([
    "--max-context",
    "65536",
  ]);

  const stopped = await stopHost(name);
  expect(stopped.ok).toBe(true);
  await waitDead(pid);
}, 60_000);
