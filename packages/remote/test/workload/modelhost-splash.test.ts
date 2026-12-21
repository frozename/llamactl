import type { z } from "zod";

import {
  computeModelHostSpecHash,
  modelhostStateFile,
  readModelHostState,
} from "@llamactl/core/engines/state";
import { resolveEnv } from "@llamactl/core/env";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildDeclaredModelEntries } from "../../src/residency/catalog.js";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";
import {
  startModelHost,
  type StartModelHostOptions,
  statusModelHost,
  stopModelHost,
} from "../../src/server/modelhost.js";
import {
  type ModelHostManifest,
  ModelHostManifestSchema,
  specForHash,
} from "../../src/workload/modelhost-schema.js";

const model = "thinkingmachines/Inkling-2-Mini";
const key = { name: "test-splash" };

function manifest(
  binary: string,
  root: string,
  port = 18933,
): z.input<typeof ModelHostManifestSchema> {
  return {
    apiVersion: "llamactl/v1" as const,
    kind: "ModelHost" as const,
    metadata: key,
    spec: {
      engine: "splash",
      node: "local",
      binary,
      endpoint: { host: "127.0.0.1", port },
      hostedModels: [{ rel: model }],
      splash: { modelDir: join(root, "base"), draftModelDir: join(root, "draft") },
      resources: { residentGiB: 28 },
      timeoutSeconds: 1,
    },
  };
}

test("Splash ModelHost binds immutable offline launch inputs", () => {
  const input = manifest("/opt/splash/python/bin/python3", "/models");
  const parsed = ModelHostManifestSchema.safeParse(input);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  const hash = computeModelHostSpecHash(specForHash(parsed.data.spec));
  const changed = ModelHostManifestSchema.parse({
    ...input,
    spec: { ...input.spec, splash: { ...input.spec.splash, draftModelDir: "/models/new-draft" } },
  });
  expect(computeModelHostSpecHash(specForHash(changed.spec))).not.toBe(hash);
  for (const patch of [
    { endpoint: { ...input.spec.endpoint, host: "0.0.0.0" }, allowExternalBind: true },
    { extraArgs: ["--host", "0.0.0.0"] },
    { env: { PYTHONPATH: "/tmp/elsewhere" } },
    { hostedModels: [{ rel: "different/Inkling-2-Mini" }] },
    { hostedModels: [{ rel: model, dflash: { enabled: true } }] },
    { readiness: { path: "/v1/models" } },
    { splash: { ...input.spec.splash, draftModelDir: "missing" } },
  ]) {
    expect(
      ModelHostManifestSchema.safeParse({ ...input, spec: { ...input.spec, ...patch } }).success,
    ).toBe(false);
  }
});

test("Splash declares only the model ID the engine actually accepts", () => {
  const spec = ModelHostManifestSchema.parse(manifest("/opt/splash/python/bin/python3", "/models"));
  const entries = buildDeclaredModelEntries({
    nodeName: "local",
    modelHosts: [spec],
    modelRuns: [],
    liveModelIds: new Set(),
  });
  expect(entries.map((entry) => entry.id)).toEqual([model]);
});

const hybrid = "Jundot/Qwen4-35B-A3B-oQ4h-mtp";
const mixed = "local/Qwen4-35B-A3B-oQ4e-mtp";
const qwen = "mlx-community/Qwen4-35B-A3B-4bit";

function fixture(
  readyStatus: string,
  modelId: string,
): { root: string; runtimeDir: string; binary: string } {
  const root = mkdtempSync(join(tmpdir(), "llamactl-splash-"));
  const runtimeDir = join(root, "runtime");
  const installation = join(root, "release");
  const binary = join(installation, "python", "bin", "python3");
  for (const dir of ["python/bin", "install", "engine"]) {
    mkdirSync(join(installation, dir), { recursive: true });
  }
  writeFileSync(
    join(installation, "release.json"),
    JSON.stringify({ version: [qwen, mixed, hybrid].includes(modelId) ? "1.9.0" : "1.7.2" }),
  );
  writeFileSync(join(installation, "install", "launcher.py"), "");
  writeFileSync(join(installation, "engine", "splash"), "", { mode: 0o755 });
  for (const dir of ["base", "draft"]) {
    mkdirSync(join(root, dir));
    writeFileSync(
      join(root, dir, "config.json"),
      JSON.stringify(
        dir === "base"
          ? [qwen, mixed, hybrid].includes(modelId)
            ? {
                model_type: "qwen4_moe",
                ...(modelId === hybrid
                  ? {
                      omlx_oqh: {
                        version: 2,
                        tensors: {
                          "language_model.model.layers.0.linear_attn.in_proj_qkv": { code: "t6" },
                          "language_model.model.layers.3.self_attn.q_proj": { code: "t6" },
                        },
                      },
                    }
                  : {}),
                quantization: {
                  bits: 4,
                  group_size: 64,
                  ...(modelId === mixed
                    ? {
                        "language_model.model.layers.0.linear_attn.in_proj_qkv": { bits: 8 },
                        "language_model.model.layers.3.self_attn.q_proj": { bits: 8 },
                      }
                    : {}),
                },
              }
            : { model_type: "inkling2_loop", quantization_config: { quant_algo: "NVFP4" } }
          : { hidden_size: 2048, vocab_size: 248320, architectures: ["DFlash2DraftModel"] },
      ),
    );
    writeFileSync(join(root, dir, "model.safetensors"), "fixture");
  }
  writeFileSync(
    binary,
    `#!${process.execPath}
const args = process.argv;
const value = (flag) => args[args.indexOf(flag) + 1];
const valid = ${String([qwen, mixed, hybrid].includes(modelId))} ? value("--model") === ${JSON.stringify(modelId)} && !args.includes("--sampling-default") && value("--max-context")==="524288" && args.includes("--persistent-cache") && process.env.SPLASH_API_KEY==="fixture-test" && !process.env.LLAMA_API_KEY : value("--model") === ${JSON.stringify(model)}
  && value("--model-dir") === ${JSON.stringify(realpathSync(join(root, "base")))}
  && value("--draft-model") === ${JSON.stringify(realpathSync(join(root, "draft")))}
  && value("--max-context") === "8192"
  && value("--verify-rows") === "auto"
  && value("--max-memory") === "28G"
  && value("--max-concurrent-requests") === "1"
  && args.includes("--offline")
  && process.env.PYTHONPATH === ${JSON.stringify(realpathSync(installation))};
if (${JSON.stringify(readyStatus)} === "no-listener") setInterval(() => {}, 1000);
else Bun.serve({
  hostname: value("--host"),
  port: Number(value("--port")),
  fetch(request) {
    if (!valid) return new Response(null, { status: 500 });
    if (new URL(request.url).pathname === "/ready") return Response.json({status: ${JSON.stringify(readyStatus)}});
    if (${String([qwen, mixed, hybrid].includes(modelId))} && request.headers.get("authorization") !== "Bearer fixture-test") return new Response(null,{status:401});
    return Response.json({data: [{max_model_len:524288,id: ${JSON.stringify(modelId)}}]});
  }
});
`,
    { mode: 0o755 },
  );
  return { root, runtimeDir, binary };
}

async function withSplash(
  readyStatus: string,
  modelId: string,
  run: (opts: StartModelHostOptions & { manifest: ModelHostManifest }) => Promise<void>,
): Promise<void> {
  const { root, runtimeDir, binary } = fixture(readyStatus, modelId);
  const reserved = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reserved.port ?? 0;
  await reserved.stop(true);
  const opts = { key, runtimeDir, workloadsDir: join(root, "workloads") };
  try {
    const input = manifest(binary, root, port);
    if ([qwen, mixed, hybrid].includes(modelId)) {
      input.spec.hostedModels = [{ rel: modelId }];
      expect(ModelHostManifestSchema.safeParse(input).success).toBe(false);
      input.spec.apiKeyRef = "env:SPLASH_FIXTURE_SECRET";
    }
    const manifestInput = ModelHostManifestSchema.parse(input);
    await run({ ...opts, manifest: manifestInput });
  } finally {
    await stopModelHost(opts);
    rmSync(root, { recursive: true, force: true });
  }
}

const splashTest = test.skipIf(process.platform !== "darwin" || process.arch !== "arm64");

splashTest("Splash publishes and stops the exact ready generation", async () => {
  await withSplash("ready", model, async (opts) => {
    const started = await startModelHost(opts);
    expect(started).toMatchObject({ ok: true });
    expect(statusModelHost(opts)).toMatchObject({ state: "Running", pid: started.pid });
    const state = readModelHostState(
      key,
      resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: opts.runtimeDir }),
    );
    expect(state).toMatchObject({
      engine: "splash",
      readiness: { path: "/ready", expectStatus: 200, expectJson: { status: "ready" } },
      modelAliases: [model],
    });
    expect(await stopModelHost(opts)).toEqual({ ok: true, pid: started.pid });
    expect(statusModelHost(opts).state).toBe("Stopped");
  });
});

splashTest(
  "Splash refuses a listing before readiness and a ready server with the wrong model",
  async () => {
    for (const [ready, listed] of [
      ["loading", model],
      ["ready", "another/Inkling-2-Mini"],
    ] as const) {
      await withSplash(ready, listed, async (opts) => {
        const result = await startModelHost(opts);
        expect(result.ok).toBe(false);
        expect(result.spawnedPid).toBeGreaterThan(0);
        expect(statusModelHost(opts).state).toBe("Stopped");
      });
    }
  },
);

splashTest("Splash rejects a model configuration symlink before dispatch", async () => {
  const { root, runtimeDir, binary } = fixture("ready", model);
  try {
    const path = join(root, "draft", "config.json");
    rmSync(path);
    symlinkSync(join(root, "base", "config.json"), path);
    const parsed = ModelHostManifestSchema.parse(manifest(binary, root));
    const opts = { key, runtimeDir, workloadsDir: join(root, "workloads"), manifest: parsed };
    const result = await startModelHost(opts);
    expect(result).toMatchObject({ ok: false, pid: null });
    expect(result.error).toContain("draft");
    expect(statusModelHost(opts).state).toBe("Stopped");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

splashTest("Splash keeps an unverified PID generation untouched", async () => {
  await withSplash("ready", model, async (opts) => {
    const started = await startModelHost(opts);
    expect(started).toMatchObject({ ok: true });
    const resolved = resolveEnv({ ...process.env, LOCAL_AI_RUNTIME_DIR: opts.runtimeDir });
    const state = readModelHostState(key, resolved);
    const stateFile = modelhostStateFile(resolved, key);
    writeFileSync(stateFile, JSON.stringify({ ...state, splashBirthId: "darwin:1:0" }));
    try {
      expect(statusModelHost(opts)).toMatchObject({ identityUnknown: true });
      expect(await stopModelHost(opts)).toMatchObject({ ok: false, pid: started.pid });
      expect(process.kill(started.pid ?? 0, 0)).toBe(true);
    } finally {
      writeFileSync(stateFile, JSON.stringify(state));
    }
  });
});

splashTest("Splash refuses readiness from another listener serving the same model", async () => {
  await withSplash("no-listener", model, async (opts) => {
    const { endpoint } = opts.manifest.spec;
    const impostor = Bun.serve({
      hostname: endpoint.host,
      port: endpoint.port,
      fetch(request) {
        return new URL(request.url).pathname === "/ready"
          ? Response.json({ status: "ready" })
          : Response.json({ data: [{ id: model }] });
      },
    });
    try {
      expect(await startModelHost(opts)).toMatchObject({
        ok: false,
        error: "Splash ready endpoint does not match the launched process and model",
      });
      expect(statusModelHost(opts).state).toBe("Stopped");
    } finally {
      await impostor.stop(true);
    }
  });
});

splashTest("Splash rejects a local checkpoint outside the qualified NVFP4 profile", async () => {
  const { root, runtimeDir, binary } = fixture("ready", model);
  try {
    writeFileSync(join(root, "base", "config.json"), '{"model_type":"inkling2_loop"}');
    const parsed = ModelHostManifestSchema.parse(manifest(binary, root));
    const opts = { key, runtimeDir, workloadsDir: join(root, "workloads"), manifest: parsed };
    const result = await startModelHost(opts);
    expect(result).toMatchObject({ ok: false, pid: null });
    expect(result.error).toContain("NVFP4");
  } finally {
    await stopModelHost({ key, runtimeDir });
    rmSync(root, { recursive: true, force: true });
  }
});

splashTest("Qwen4 validates authenticated context metadata and reuses the listener", async () => {
  await withSplash("ready", qwen, async (opts) => {
    const start = {
      ...opts,
      env: { ...process.env, SPLASH_FIXTURE_SECRET: "fixture-test" },
      timeoutSeconds: 4,
    };
    const first = await startModelHost(start);
    expect(first.ok).toBe(true);
    expect((await startModelHost(start)).pid).toBe(first.pid);
  });
});

for (const id of [mixed, hybrid]) {
  splashTest(`${id} requires authentication and advertises its own identity`, async () => {
    await withSplash("ready", id, async (opts) => {
      const start = {
        ...opts,
        env: { ...process.env, SPLASH_FIXTURE_SECRET: "fixture-test" },
        timeoutSeconds: 4,
      };
      const first = await startModelHost(start);
      expect(first.ok).toBe(true);
      expect((await startModelHost(start)).pid).toBe(first.pid);
    });
  });

  splashTest(`${id} refuses the uniform checkpoint`, async () => {
    await withSplash("ready", id, async (opts) => {
      const base = opts.manifest.spec.splash?.modelDir;
      if (!base) throw new Error("Missing fixture directory");
      writeFileSync(
        join(base, "config.json"),
        JSON.stringify({ model_type: "qwen4_moe", quantization: { bits: 4, group_size: 64 } }),
      );
      const result = await startModelHost({
        ...opts,
        env: { ...process.env, SPLASH_FIXTURE_SECRET: "fixture-test" },
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("mixed Qwen4");
    });
  });
}
