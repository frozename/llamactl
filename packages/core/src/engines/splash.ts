import { basename, dirname, isAbsolute, join, sep } from "node:path";

import type {
  EngineAdapter,
  EngineBootEnv,
  ModelHostReadiness,
  ModelHostSpecForEngine,
} from "./types.js";

import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "../safe-fs.js";
import { gracefulShutdown, pollUntilModelIds } from "./lifecycle.js";

export const SPLASH_QWEN_ID = "mlx-community/Qwen4-35B-A3B-4bit";
const OQH_QWEN_ID = "Jundot/Qwen4-35B-A3B-oQ4h-mtp";
const MIXED_QWEN_ID = "local/Qwen4-35B-A3B-oQ4e-mtp";

export function isSplashQwen(id: string | undefined): boolean {
  return id === SPLASH_QWEN_ID || id === MIXED_QWEN_ID || id === OQH_QWEN_ID;
}

export const SPLASH_MODEL_ID = "thinkingmachines/Inkling-2-Mini";

export const SPLASH_READINESS = {
  path: "/ready",
  expectStatus: 200,
  expectJson: { status: "ready" },
} satisfies ModelHostReadiness;

function requireExecutable(path: string): void {
  if (!lstatSync(path).isFile()) throw new Error("not a regular file");
  accessSync(path, constants.X_OK);
}

function releaseRoot(binary: string, version: string): string {
  if (!isAbsolute(binary) || basename(binary) !== "python3") throw new Error("invalid interpreter");
  const root = realpathSync(dirname(dirname(dirname(binary))));
  if (basename(dirname(binary)) !== "bin" || basename(dirname(dirname(binary))) !== "python") {
    throw new Error("invalid interpreter layout");
  }
  const interpreter = realpathSync(binary);
  if (!interpreter.startsWith(join(root, "python", "bin") + sep)) {
    throw new Error("interpreter escapes the Splash release");
  }
  requireExecutable(interpreter);
  const releaseFile = join(root, "release.json");
  if (!lstatSync(releaseFile).isFile()) throw new Error("missing release record");
  const release = JSON.parse(readFileSync(releaseFile, "utf8")) as {
    version?: string;
  };
  if (release.version !== version) throw new Error("unsupported version");
  if (!lstatSync(join(root, "install", "launcher.py")).isFile())
    throw new Error("missing launcher");
  requireExecutable(join(root, "engine", "splash"));
  return root;
}

function artifactPath(directory: string, label: string): string {
  try {
    if (!isAbsolute(directory) || !lstatSync(directory).isDirectory()) {
      throw new Error("invalid directory");
    }
    const root = realpathSync(directory);
    if (!lstatSync(join(root, "config.json")).isFile()) throw new Error("missing config.json");
    const weights = readdirSync(root, { withFileTypes: true }).filter((entry) =>
      entry.name.endsWith(".safetensors"),
    );
    if (weights.length === 0 || weights.some((entry) => !entry.isFile())) {
      throw new Error("missing regular safetensors");
    }
    return root;
  } catch {
    throw new Error(
      `Splash requires an existing local ${label} directory with config.json and regular safetensors files`,
    );
  }
}

function validateBase(model: string, modelId: string | undefined): void {
  const baseConfig = JSON.parse(readFileSync(join(model, "config.json"), "utf8")) as {
    model_type?: string;
    quantization?: {
      bits?: number;
      group_size?: number;
      "language_model.model.layers.0.linear_attn.in_proj_qkv"?: { bits?: number };
      "language_model.model.layers.3.self_attn.q_proj"?: { bits?: number };
    };
    omlx_oqh?: { version?: number; tensors?: Record<string, { code?: string }> };
    quantization_config?: { quant_algo?: string };
  } | null;
  if (isSplashQwen(modelId)) {
    if (
      baseConfig?.model_type !== "qwen4_moe" ||
      baseConfig.quantization?.bits !== 4 ||
      baseConfig.quantization.group_size !== 64
    )
      throw new Error("Expected Qwen4 MLX 4-bit checkpoint");
    if (
      modelId === MIXED_QWEN_ID &&
      (baseConfig.quantization["language_model.model.layers.0.linear_attn.in_proj_qkv"]?.bits !==
        8 ||
        baseConfig.quantization["language_model.model.layers.3.self_attn.q_proj"]?.bits !== 8)
    )
      throw new Error("Expected mixed Qwen4 attention projections");
    if (
      modelId === OQH_QWEN_ID &&
      (baseConfig.omlx_oqh?.version !== 2 ||
        baseConfig.omlx_oqh.tensors?.["language_model.model.layers.0.linear_attn.in_proj_qkv"]
          ?.code !== "t6" ||
        baseConfig.omlx_oqh.tensors?.["language_model.model.layers.3.self_attn.q_proj"]?.code !==
          "t6")
    )
      throw new Error("Expected mixed Qwen4 oQh v2 attention projections");
  } else if (
    baseConfig?.model_type !== "inkling2_loop" ||
    baseConfig.quantization_config?.quant_algo !== "NVFP4"
  ) {
    throw new Error("Splash requires the Inkling-2-Mini NVFP4 base checkpoint");
  }
}

function splashArtifacts(spec: ModelHostSpecForEngine): {
  release: string;
  model: string;
  draft: string;
} {
  const qwen = isSplashQwen(spec.hostedModels[0]?.rel);
  const version = qwen ? "1.9.0" : "1.7.2";
  let release: string;
  try {
    release = releaseRoot(spec.binary, version);
  } catch {
    throw new Error(
      `Splash requires an existing ${version} release with its bundled python/bin/python3 and native engine`,
    );
  }
  if (spec.splash === undefined)
    throw new Error("Splash requires local modelDir and draftModelDir");
  const model = artifactPath(spec.splash.modelDir, "base model");
  const draft = artifactPath(spec.splash.draftModelDir, "draft model");
  if (model === draft) throw new Error("Splash requires distinct base and draft models");
  validateBase(model, spec.hostedModels[0]?.rel);
  const draftConfig = JSON.parse(readFileSync(join(draft, "config.json"), "utf8")) as {
    architectures?: unknown;
    hidden_size?: number;
    vocab_size?: number;
  } | null;
  if (
    (qwen && (draftConfig?.hidden_size !== 2048 || draftConfig.vocab_size !== 248320)) ||
    !Array.isArray(draftConfig?.architectures) ||
    !draftConfig.architectures.includes("DFlash2DraftModel")
  ) {
    throw new Error("Splash requires a local DFlash2 draft checkpoint");
  }
  return { release, model, draft };
}

function splashStateDir(env: EngineBootEnv): string {
  if (env.LLAMACTL_RUNTIME_DIR === undefined || env.workloadName === undefined) {
    throw new Error("Splash requires a workload runtime directory");
  }
  return join(env.LLAMACTL_RUNTIME_DIR, "workloads", env.workloadName, ".splash");
}

export const splashEngine: EngineAdapter = {
  name: "splash",

  validateSpec(spec) {
    if (process.platform !== "darwin" || process.arch !== "arm64" || typeof Bun === "undefined") {
      return { ok: false, error: "Splash requires Bun on Apple Silicon macOS" };
    }
    const model = spec.hostedModels[0];
    if (
      spec.endpoint.host !== "127.0.0.1" ||
      spec.extraArgs.length !== 0 ||
      spec.hostedModels.length !== 1 ||
      model === undefined ||
      (model.rel !== SPLASH_MODEL_ID && !isSplashQwen(model.rel)) ||
      model.lora_path !== undefined ||
      model.dflash !== undefined ||
      model.omlx !== undefined ||
      spec.readiness !== undefined
    ) {
      return { ok: false, error: "Invalid fixed offline Splash launch profile" };
    }
    try {
      splashArtifacts(spec);
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
    return { ok: true };
  },

  prepareLaunch(_spec, env) {
    const state = splashStateDir(env);
    mkdirSync(state, { recursive: true, mode: 0o700 });
    if (!lstatSync(state).isDirectory()) throw new Error("Splash runtime path is not a directory");
    chmodSync(state, 0o700);
    return Promise.resolve();
  },

  buildBootCommand(spec, env): ReturnType<EngineAdapter["buildBootCommand"]> {
    const { release, model, draft } = splashArtifacts(spec);
    const modelId = spec.hostedModels[0]?.rel;
    if (modelId === undefined) throw new Error("Splash requires one hosted model");
    const state = splashStateDir(env);
    if (isSplashQwen(modelId))
      return {
        binary: join(release, "python", "bin", "python3"),
        args: [
          "-B",
          "-P",
          "-m",
          "install.launcher",
          "serve",
          "--model",
          modelId,
          "--model-dir",
          model,
          "--draft-model",
          draft,
          "--offline",
          "--host",
          "127.0.0.1",
          "--port",
          String(spec.endpoint.port),
          "--max-context",
          "524288",
          "--kv-format",
          "nvfp4",
          "--max-concurrent-requests",
          "1",
          "--no-webui",
          "--state-format",
          "fp32",
          "--cached-states",
          "exact",
          "--persistent-cache",
          "--cache-dir",
          join(state, "prefix"),
          "--max-cache-disk",
          "24G",
        ],
        envOverrides: {
          PYTHONPATH: release,
          PYTHONNOUSERSITE: "1",
          PYTHONDONTWRITEBYTECODE: "1",
          HF_HUB_OFFLINE: "1",
          TRANSFORMERS_OFFLINE: "1",
          SPLASH_DATA_DIR: state,
          SPLASH_SPLIT_QWEN_CONTROL: "1",
        },
      };
    return {
      binary: join(release, "python", "bin", "python3"),
      args: [
        "-B",
        "-P",
        "-m",
        "install.launcher",
        "serve",
        "--model",
        modelId,
        "--model-dir",
        model,
        "--draft-model",
        draft,
        "--language-only",
        "--offline",
        "--host",
        "127.0.0.1",
        "--port",
        String(spec.endpoint.port),
        "--max-context",
        "8192",
        "--verify-rows",
        "auto",
        "--max-memory",
        "28G",
        "--max-cache-disk",
        "0",
        "--max-concurrent-requests",
        "1",
        "--disable-ane",
        "--activations",
        "bf16",
        "--cached-states",
        "exact",
        "--no-webui",
      ],
      envOverrides: {
        PYTHONPATH: release,
        PYTHONNOUSERSITE: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        // The retained benchmark install redirects Splash's state via this variable.
        INKLING_SPLASH_BENCH_STATE: state,
      },
    };
  },

  probeReady(endpoint, timeoutMs) {
    return pollUntilModelIds(endpoint, timeoutMs, SPLASH_READINESS);
  },

  teardown(pid, identity) {
    return gracefulShutdown(pid, 10_000, identity);
  },
};
