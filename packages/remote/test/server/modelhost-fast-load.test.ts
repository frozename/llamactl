import type { ChildProcess, spawn as nodeSpawn } from "node:child_process";

import { ENGINES } from "@llamactl/core/engines";
import {
  createResidencyLeases,
  getResidencyLeaseRegistry,
  setResidencyLeaseRegistry,
} from "@llamactl/core/residency/leases";
import { planProfileSwitch } from "@llamactl/core/residency/planner";
import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ManagedLaunchAdmission } from "../../src/residency/managed-launch-admission.js";
import type { StartModelHostOptions, StartModelHostResult } from "../../src/server/modelhost.js";
import type { FixtureDirs } from "../fixtures/engine-survival-helpers.js";

import {
  __setResidencyApplyProfileStepsForTests,
  applyResidencyProfile,
} from "../../src/residency/apply-profile.js";
import { openResidencyOperationStore } from "../../src/residency/store.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import { startModelHost } from "../../src/server/modelhost.js";
import { applyManifest } from "../../src/workload/apply.js";
import { ModelHostManifestSchema } from "../../src/workload/modelhost-schema.js";
import { saveModelHost } from "../../src/workload/modelhost-store.js";
import {
  baseEnv,
  ephemeralPort,
  makeFixtureDirs,
  manifestFor,
} from "../fixtures/engine-survival-helpers.js";

const TOKEN = "hermetic-isolated-fast-load-key";
const MARKER = "/llamactl-fast-load-identity.json";
const ARTIFACT = "/survival-model.gguf";
const BLOCK_BYTES = 4096;
const BYTE_RANGE = `bytes=0-${String(BLOCK_BYTES - 1)}`;
const BODY = Buffer.alloc(BLOCK_BYTES, 42);
const SIDE_CAR = join(import.meta.dir, "../../../../tools/model-range-cache/model_range_cache.py");

function digest(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const deadline = AbortSignal.timeout(10_000);
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  deadline.addEventListener("abort", cancel, { once: true });
  let result = "";
  try {
    while (!result.includes("\n")) {
      const read = await reader.read();
      if (deadline.aborted) throw new Error("cache fixture did not announce its port within 10s");
      if (read.done) throw new Error("cache fixture exited before announcing its port");
      result += decoder.decode(read.value, { stream: true });
    }
    return result.split("\n")[0] ?? "";
  } finally {
    deadline.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

test(
  "the ModelHost uses a pinned cache before the mock loader and the default reverts to direct reads",
  checkCacheBeforeMockLoader,
  20_000,
);

async function checkCacheBeforeMockLoader(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "llamactl-fast-load-"));
  const manifestBody = JSON.stringify({
    version: 1,
    blockBytes: BLOCK_BYTES,
    artifacts: [{ path: ARTIFACT, size: BODY.length, blocks: [digest(BODY)] }],
  });
  const manifestFile = join(root, "artifact.json");
  const tokenFile = join(root, "token");
  writeFileSync(manifestFile, manifestBody);
  writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
  let originRequests = 0;
  let corruptOrigin = false;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      if (
        new URL(request.url).pathname !== ARTIFACT ||
        request.headers.get("Range") !== BYTE_RANGE
      ) {
        return new Response(null, { status: 404 });
      }
      originRequests += 1;
      return new Response(corruptOrigin ? Buffer.alloc(BLOCK_BYTES) : BODY, {
        status: 206,
        headers: { "Content-Range": `bytes 0-${String(BLOCK_BYTES - 1)}/${String(BODY.length)}` },
      });
    },
  });
  const sidecar = Bun.spawn(
    [
      "python3",
      SIDE_CAR,
      "serve",
      "--manifest",
      manifestFile,
      "--origin",
      origin.url.origin,
      "--arena",
      join(root, "arena"),
      "--max-bytes",
      "12288",
      "--control-token-file",
      tokenFile,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const { listen } = JSON.parse(await firstLine(sidecar.stdout)) as { listen: string };
    const mountMarker = await (await fetch(listen + MARKER)).text();
    const events: unknown[] = [];
    const config = {
      port: Number(new URL(listen).port),
      tokenRef: "env:FIXTURE_FAST_LOAD_TOKEN",
      manifestSha256: digest(manifestBody),
      timeoutMs: 3000,
      maxBytes: BLOCK_BYTES,
      blocks: [{ path: ARTIFACT, index: 0 }],
    };

    const launch = async (
      name: string,
      loader: string,
      options: Record<string, unknown> = {},
      marker = mountMarker,
      modelFile = BODY,
      owner: Pick<StartModelHostOptions, "checkSpawn" | "commitReadiness" | "onEvent"> = {},
    ): Promise<{
      result: StartModelHostResult;
      spawn: typeof nodeSpawn;
      originAtSpawn: number;
      loaderAttempts: number;
      dirs: FixtureDirs;
    }> => {
      const dirs = makeFixtureDirs(root);
      const port = ephemeralPort();
      const manifest = manifestFor(
        name,
        join(dirs.binDir, "llama-server"),
        dirs.modelsDir,
        port,
        options,
      );
      const modelPath = join(dirs.modelsDir, "survival", "survival-model.gguf");
      writeFileSync(join(dirs.modelsDir, "survival", MARKER.slice(1)), marker);
      writeFileSync(modelPath, modelFile);
      let originAtSpawn = -1;
      let loaderAttempts = 0;
      const spawn = mock((_binary: string, args: string[]): ChildProcess => {
        expect(args[args.indexOf("-m") + 1]).toBe(modelPath);
        originAtSpawn = originRequests;
        return Object.assign(new EventEmitter() as ChildProcess, { pid: 4321 });
      }) as unknown as typeof nodeSpawn;
      const result = await startModelHost({
        key: { name },
        manifest,
        env: { ...baseEnv(dirs, port), FIXTURE_FAST_LOAD_TOKEN: TOKEN },
        runtimeDir: dirs.runtimeDir,
        workloadsDir: dirs.workloadsDir,
        engineScope: null,
        findListenerPid: () => Promise.resolve(null),
        spawn,
        ...owner,
        onEvent: (event) => {
          events.push(event);
          owner.onEvent?.(event);
        },
        probeReady: async () => {
          loaderAttempts += 1;
          // The engine stub makes the same ranged shard read as the loader's mount.
          const reply = await fetch(loader + ARTIFACT, { headers: { Range: BYTE_RANGE } });
          const body = Buffer.from(await reply.arrayBuffer());
          return {
            ready: reply.status === 206 && body.equals(BODY),
            modelIds: [ARTIFACT.slice(1)],
          };
        },
      });
      return { result, spawn, originAtSpawn, loaderAttempts, dirs };
    };

    const direct = await launch("direct", origin.url.origin);
    expect(direct.result.ok).toBe(true);
    expect(direct.originAtSpawn).toBe(0);
    expect(direct.loaderAttempts).toBe(1);
    expect(originRequests).toBe(1);

    const wrong = await launch("bad-mount", listen, { artifactPrefetch: config }, "{}");
    expect(wrong.result.ok).toBe(false);
    expect(wrong.result.error).toContain("mount identity");
    expect(wrong.spawn).not.toHaveBeenCalled();
    expect(
      existsSync(join(wrong.dirs.runtimeDir, "workloads", "bad-mount", "modelhost.state")),
    ).toBe(false);
    expect(originRequests).toBe(1);

    const decoy = await launch(
      "bad-shard",
      listen,
      { artifactPrefetch: config },
      mountMarker,
      Buffer.alloc(0),
    );
    expect(decoy.result.error).toContain("mount identity");
    expect(decoy.spawn).not.toHaveBeenCalled();
    expect(originRequests).toBe(1);
    corruptOrigin = true;
    const rejected = await launch("corrupt", listen, { artifactPrefetch: config });
    expect(rejected.result.ok).toBe(false);
    expect(rejected.result.error).toContain("502");
    expect(rejected.spawn).not.toHaveBeenCalled();
    corruptOrigin = false;

    const cached = await launch("cached", listen, { artifactPrefetch: config });
    expect(cached.result.ok).toBe(true);
    expect(cached.originAtSpawn).toBe(3);
    expect(cached.loaderAttempts).toBe(1);
    expect(originRequests).toBe(3);

    const warm = await launch("warm", listen, { artifactPrefetch: config });
    expect(warm.result.ok).toBe(true);
    expect(warm.originAtSpawn).toBe(3);
    expect(originRequests).toBe(3);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "artifact-prefetch",
        storedBlocks: 1,
        originBytes: BLOCK_BYTES,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "artifact-prefetch", cachedBlocks: 1, originBytes: 0 }),
    );
    expect(JSON.stringify(events)).not.toContain(TOKEN);

    let ownerCurrent = true;
    const commitReadiness = mock((_pid: number): undefined => undefined);
    const checkSpawn = mock((): string | undefined =>
      ownerCurrent ? undefined : "owner claim expired",
    );
    const ownerReady = await launch(
      "owner-ready",
      listen,
      { artifactPrefetch: config },
      mountMarker,
      BODY,
      {
        commitReadiness,
        checkSpawn,
      },
    );
    expect(ownerReady.result.ok).toBe(true);
    expect(commitReadiness).toHaveBeenCalledWith(4321);
    commitReadiness.mockClear();

    const ownerRevoked = await launch(
      "owner-revoked",
      listen,
      { artifactPrefetch: config },
      mountMarker,
      BODY,
      {
        commitReadiness,
        checkSpawn,
        onEvent: (event) => {
          if (
            typeof event === "object" &&
            event !== null &&
            "type" in event &&
            event.type === "artifact-prefetch"
          ) {
            ownerCurrent = false;
          }
        },
      },
    );
    expect(ownerRevoked.result).toMatchObject({
      ok: false,
      preDispatchRefusal: "owner claim expired",
    });
    expect(ownerRevoked.spawn).not.toHaveBeenCalled();
    expect(commitReadiness).not.toHaveBeenCalled();
    expect(existsSync(join(ownerRevoked.dirs.workloadsDir, "owner-revoked.yaml"))).toBe(false);
    expect(originRequests).toBe(3);

    const reverted = await launch("reverted", origin.url.origin);
    expect(reverted.result.ok).toBe(true);
    expect(reverted.originAtSpawn).toBe(3);
    expect(originRequests).toBe(4);
  } finally {
    sidecar.kill();
    await sidecar.exited;
    await origin.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

test("the manifest stores the bounded opt-in with the actual ModelHost schema", () => {
  const config = {
    port: 1234,
    tokenRef: "file:/test/owner/cache-token",
    manifestSha256: "a".repeat(64),
    timeoutMs: 3000,
    maxBytes: BLOCK_BYTES,
    blocks: [{ path: ARTIFACT, index: 0 }],
  };
  const root = mkdtempSync(join(tmpdir(), "llamactl-fast-load-schema-"));
  try {
    const dirs = makeFixtureDirs(root);
    const parse = (
      overrides: Record<string, unknown>,
    ): ReturnType<typeof ModelHostManifestSchema.safeParse> =>
      ModelHostManifestSchema.safeParse(
        manifestFor("scratch", join(dirs.binDir, "llama-server"), dirs.modelsDir, 49152, {
          artifactPrefetch: config,
          ...overrides,
        }),
      );
    expect(parse({}).success).toBe(true);
    expect(parse({ engine: "kapitsa" }).success).toBe(false);
    expect(parse({ extraArgs: ["--model=/different/artifact.gguf"] }).success).toBe(false);
    expect(
      parse({ artifactPrefetch: { ...config, blocks: [...config.blocks, ...config.blocks] } })
        .success,
    ).toBe(false);
    expect(parse({ artifactPrefetch: { ...config, tokenRef: TOKEN } }).success).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an active lease, failed prefetch and cancellation preserve the running host and release the drain", async () => {
  const root = mkdtempSync(join(tmpdir(), "llamactl-fast-load-restart-"));
  const previousLeases = getResidencyLeaseRegistry();
  const leases = createResidencyLeases();
  setResidencyLeaseRegistry(leases);
  const originalTeardown = ENGINES.llamacpp.teardown.bind(ENGINES.llamacpp);
  const teardown = mock(() => Promise.resolve());
  ENGINES.llamacpp.teardown = teardown;
  const reachedControl = Promise.withResolvers<undefined>();
  const releaseControl = Promise.withResolvers<undefined>();
  let requests = 0;
  let mode: "failure" | "wait" | "ready" = "failure";
  const liveIdentity = { manifestSha256: "a".repeat(64), mountId: "c".repeat(32) };
  const sidecar = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      requests += 1;
      if (mode === "wait") {
        reachedControl.resolve(undefined);
        await releaseControl.promise;
      }
      if (mode !== "ready") return new Response("unavailable", { status: 503 });
      if (request.method === "GET") {
        return Response.json({
          ...liveIdentity,
          blockBytes: BLOCK_BYTES,
          artifacts: { [ARTIFACT]: { blocks: 1, size: BLOCK_BYTES } },
        });
      }
      return Response.json({
        ...((await request.json()) as Record<string, unknown>),
        outcome: "cached",
        originBytes: 0,
      });
    },
  });
  try {
    const name = "running-fast-load";
    const dirs = makeFixtureDirs(root);
    const port = ephemeralPort();
    const binary = join(dirs.binDir, "llama-server");
    const engineSpawn = mock(() =>
      Object.assign(new EventEmitter() as ChildProcess, { pid: process.pid }),
    );
    const options = {
      key: { name },
      env: { ...baseEnv(dirs, port), FIXTURE_FAST_LOAD_TOKEN: TOKEN },
      runtimeDir: dirs.runtimeDir,
      workloadsDir: dirs.workloadsDir,
      engineScope: null,
      identity: {
        processStartMs: (): number => 0,
        processCommand: (): string => binary,
        probe: (): undefined => undefined,
      },
      spawn: engineSpawn as unknown as typeof nodeSpawn,
      probeReady: (): Promise<{ ready: boolean; modelIds: string[] }> =>
        Promise.resolve({ ready: true, modelIds: [ARTIFACT.slice(1)] }),
    };
    const original = manifestFor(name, binary, dirs.modelsDir, port);
    expect(await startModelHost({ ...options, manifest: original })).toMatchObject({
      ok: true,
      pid: process.pid,
    });
    const desiredManifest = join(dirs.workloadsDir, `${name}.yaml`);
    const priorDesired = readFileSync(desiredManifest, "utf8");
    const changed = manifestFor(name, binary, dirs.modelsDir, port, {
      artifactPrefetch: {
        port: sidecar.port,
        tokenRef: "env:FIXTURE_FAST_LOAD_TOKEN",
        manifestSha256: liveIdentity.manifestSha256,
        timeoutMs: 1000,
        maxBytes: BLOCK_BYTES,
        blocks: [{ path: ARTIFACT, index: 0 }],
      },
    });
    const active = leases.acquire(name);
    if (!active.ok) throw new Error("lease fixture could not acquire");
    const refused = await startModelHost({ ...options, manifest: changed });
    expect(refused.refused?.reason).toBe("LeasesActive");
    expect(requests).toBe(0);
    active.lease.release();
    const failed = await startModelHost({ ...options, manifest: changed });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("503");
    expect(leases.snapshot(name).phase).toBe("open");

    mode = "wait";
    const caller = new AbortController();
    const pending = startModelHost({ ...options, manifest: changed, signal: caller.signal });
    await reachedControl.promise;
    expect(leases.snapshot(name).phase).toBe("draining");
    caller.abort();
    expect(await pending).toMatchObject({ ok: false, error: "artifact prefetch cancelled" });
    expect(leases.snapshot(name).phase).toBe("open");

    mode = "ready";
    writeFileSync(join(dirs.modelsDir, "survival", MARKER.slice(1)), JSON.stringify(liveIdentity));
    writeFileSync(join(dirs.modelsDir, "survival", ARTIFACT.slice(1)), BODY);
    const atReceipt = new AbortController();
    const cancelledAtReceipt = await startModelHost({
      ...options,
      manifest: changed,
      signal: atReceipt.signal,
      onEvent: (event) => {
        if (
          typeof event === "object" &&
          event !== null &&
          "type" in event &&
          event.type === "artifact-prefetch"
        ) {
          atReceipt.abort();
        }
      },
    });
    expect(cancelledAtReceipt).toMatchObject({ ok: false, error: "artifact prefetch cancelled" });
    expect(leases.snapshot(name).phase).toBe("open");
    expect(readFileSync(desiredManifest, "utf8")).toBe(priorDesired);

    const reverted = await startModelHost({ ...options, manifest: original });
    expect(reverted).toMatchObject({ ok: true, pid: process.pid });
    expect(engineSpawn).toHaveBeenCalledTimes(1);
    expect(teardown).not.toHaveBeenCalled();
    expect(requests).toBe(4);
  } finally {
    releaseControl.resolve(undefined);
    await sidecar.stop(true);
    ENGINES.llamacpp.teardown = originalTeardown;
    setResidencyLeaseRegistry(previousLeases);
    rmSync(root, { recursive: true, force: true });
  }
});

test("eviction apply and wet profile switching refuse before touching the incumbent", async () => {
  const root = mkdtempSync(join(tmpdir(), "llamactl-fast-load-profile-"));
  const stop = mock((): Promise<{ ok: true }> => Promise.resolve({ ok: true }));
  const start = mock((): Promise<{ ok: true }> => Promise.resolve({ ok: true }));
  __setResidencyApplyProfileStepsForTests({ stop, start });
  try {
    const dirs = makeFixtureDirs(root);
    const target = ModelHostManifestSchema.parse(
      manifestFor("code-b", join(dirs.binDir, "llama-server"), dirs.modelsDir, 49152, {
        artifactPrefetch: {
          port: 49153,
          tokenRef: "file:/test/owner/cache-token",
          manifestSha256: "a".repeat(64),
          timeoutMs: 1000,
          maxBytes: BLOCK_BYTES,
          blocks: [{ path: ARTIFACT, index: 0 }],
        },
      }),
    );
    const getClient = mock((): never => {
      throw new Error("eviction must refuse before touching the client");
    });
    const applied = await applyManifest({
      manifest: {
        ...target,
        metadata: { ...target.metadata, annotations: { "llamactl.io/evict": "chat-a" } },
      },
      getClient,
    });
    expect(applied.ok).toBe(false);
    if (!applied.ok) expect(applied.error).toContain("cannot evict another workload");
    expect(getClient).not.toHaveBeenCalled();

    saveModelHost(target, dirs.workloadsDir);
    const plan = planProfileSwitch({
      node: "local",
      to: "code",
      budgetGiB: 4,
      groups: [],
      workloads: [
        { id: "chat-a", profiles: ["chat"], state: "ready", expectedMemoryGiB: 2 },
        { id: "code-b", profiles: ["code"], state: "downloaded", expectedMemoryGiB: 2 },
      ],
      nowMs: Date.now(),
    });
    if (!plan.ok) throw new Error(plan.detail);
    expect(plan.victims).toEqual(["chat-a"]);
    const storePath = join(root, "residency.sqlite");
    const result = await applyResidencyProfile({
      plan,
      dryRun: false,
      storePath,
      workloadsDir: dirs.workloadsDir,
      registry: null,
    });
    expect(result.refusal?.reason).toBe("ArtifactPrefetchRequiresDirectStart");
    expect(stop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(existsSync(storePath)).toBe(false);

    // The opted-in manifest appears after the initial managed preflight.
    const { artifactPrefetch: _prefetch, ...plainSpec } = target.spec;
    saveModelHost({ ...target, spec: plainSpec }, dirs.workloadsDir);
    openResidencyOperationStore({ path: storePath }).close();
    const preflightProfile = mock((): undefined => {
      saveModelHost(target, dirs.workloadsDir);
      return undefined;
    });
    const managedLaunchAdmission: ManagedLaunchAdmission = {
      preflightProfile,
      run: () => Promise.resolve({ ran: false, detail: "unexpected managed launch" }),
    };
    const registry = createResidencyLeases();
    const late = await applyResidencyProfile({
      plan,
      dryRun: false,
      storePath,
      workloadsDir: dirs.workloadsDir,
      registry,
      managedLaunchAdmission,
    });
    expect(stop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(late.ok).toBe(false);
    const verify = late.steps.find((step) => step.action === "verify");
    expect(verify?.detail).toContain("requires direct activation");
    expect(preflightProfile).toHaveBeenCalledTimes(1);
    expect(registry.snapshot("chat-a").phase).toBe("open");
  } finally {
    __setResidencyApplyProfileStepsForTests(null);
    rmSync(root, { recursive: true, force: true });
  }
});
