import type { BootResult, ModelSpec, PerfSuiteLoadHooks } from "@llamactl/eval";

import { ensureModelServing, launchGateRefusal, teardownIfOwned } from "@llamactl/eval";

import { existsSync } from "../safe-fs.js";

/**
 * `llamactl eval perf --launch` boots llama-server through the eval matrix
 * lifecycle inside the perf suite's load hooks. The hooks own no process
 * themselves; they delegate ownership-aware boot and teardown to
 * ensureModelServing/teardownIfOwned so an already-serving engine is never
 * killed by eval perf.
 */

export interface EvalPerfLaunchDeps {
  ensure(spec: ModelSpec): Promise<BootResult>;
  teardown(boot: BootResult): Promise<void>;
}

export const defaultLaunchDeps = (): EvalPerfLaunchDeps => {
  return {
    ensure: async (spec) =>
      await ensureModelServing(spec, {
        launchRefusal: (candidate, lease) =>
          launchGateRefusal(candidate.name, candidate.gguf_path, lease),
      }),
    teardown: teardownIfOwned,
  };
};

export interface ValidateLaunchInput {
  engine: string;
  hostname: string;
  url: string;
  flags: readonly string[] | null;
  model: string;
}

export type LaunchValidationResult = { spec: ModelSpec } | { error: string };

// IPv6 loopback is not a launch target: the matrix lifecycle puts spec.host
// both in `http://${host}:${port}` probe URLs and in llama-server --host, so
// neither the bracketed nor the bare form of ::1 works for both.
function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

// These llama-server flags set the model source or the plain-HTTP listener.
// buildLlamaCppBootCommand (packages/eval/src/matrix/lifecycle.ts) passes
// `-m <--gguf> --host --port` before extra_args and llama.cpp keeps the last
// value, so a repeat in --flags would launch an artifact that the #517
// residency gate and the gguf provenance never saw, or move or TLS-wrap the
// listener (or /health, via --api-prefix) so the plain-HTTP boot probe never
// answers. llama.cpp normalises '_' to '-' in '--' tokens. Part of #521.
export const LAUNCH_OWNED_FLAGS: readonly string[] = [
  "-m",
  "--model",
  "-mu",
  "--model-url",
  "-hf",
  "-hfr",
  "--hf-repo",
  "-dr",
  "--docker-repo",
  "--host",
  "--port",
  "--api-prefix",
  "--ssl-key-file",
  "--ssl-cert-file",
];

// Part of #517. llama.cpp applies LLAMA_ARG_MODEL_URL / LLAMA_ARG_HF_REPO /
// LLAMA_ARG_DOCKER_REPO when -mu / -hf / -dr are missing from argv. The
// launched llama-server inherits this process's environment, so any of them
// would replace or redownload the --gguf artifact the residency gate checked.
// LLAMA_ARG_MODEL is overridden by the launch's own -m, and LLAMA_ARG_HF_FILE
// is used only together with a repo.
export const LAUNCH_MODEL_SOURCE_ENV: readonly string[] = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
];

export function launchModelSourceEnvRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const name of LAUNCH_MODEL_SOURCE_ENV) {
    const value = env[name];
    if (typeof value === "string" && value !== "") {
      return `--launch cannot run with ${name} set in the environment; llama-server reads it when -mu/-hf/-dr are missing from argv and would load an artifact other than --gguf`;
    }
  }
  return null;
}

function ownedFlagName(token: string): string {
  if (!token.startsWith("--")) return token;
  const eq = token.indexOf("=");
  const flag = eq === -1 ? token : token.slice(0, eq);
  return flag.replaceAll("_", "-");
}

// The scan is token-wise, so a value spelled like an owned flag (`--alias
// --port`) is refused too. Exact names only: --model-draft, -md, -ngl and
// --ssl-ciphers stay legal.
export function launchOwnedFlag(flags: readonly string[]): string | null {
  for (const token of flags) {
    const name = ownedFlagName(token);
    if (LAUNCH_OWNED_FLAGS.includes(name)) return name;
  }
  return null;
}

export function validateLaunch(
  values: Record<string, string>,
  input: ValidateLaunchInput,
): LaunchValidationResult {
  const engine = values["--engine"] ?? input.engine;
  if (engine !== "llamacpp") {
    return {
      error: `--launch starts llama-server through the eval matrix lifecycle and supports only --engine llamacpp (got ${engine})`,
    };
  }

  const hostname = input.hostname;
  if (hostname.startsWith("[")) {
    return {
      error: `--launch does not support an IPv6 --url (got ${hostname}); use 127.0.0.1 or localhost`,
    };
  }
  if (!isLoopback(hostname)) {
    return {
      error: `--launch needs a loopback --url (got ${hostname}); the engine is started on this machine`,
    };
  }

  const parsed = new URL(input.url);
  if (parsed.protocol !== "http:") {
    return {
      error: `--launch needs an http:// --url (got ${parsed.protocol}); the eval matrix lifecycle starts and probes llama-server over plain HTTP`,
    };
  }
  if (parsed.port === "") {
    return { error: "--launch needs an explicit port in --url" };
  }

  const binary = values["--binary"];
  const gguf = values["--gguf"];
  if (binary === undefined || gguf === undefined) {
    return { error: "--launch needs --binary <path> and --gguf <path>" };
  }
  if (!existsSync(binary)) {
    return { error: `--launch needs an existing --binary (not found: ${binary})` };
  }
  if (!existsSync(gguf)) {
    return { error: `--launch needs an existing --gguf (not found: ${gguf})` };
  }
  if (values["--pid"] !== undefined) {
    return {
      error:
        "--pid cannot be combined with --launch; the launched engine's PID is not known before the suite starts",
    };
  }
  if (values["--ctx"] !== undefined) {
    return {
      error:
        "--ctx cannot be combined with --launch; the launched engine's context size comes from --ctx-size/-c in --flags",
    };
  }

  const owned = launchOwnedFlag(input.flags ?? []);
  if (owned !== null) {
    return {
      error: `--flags cannot carry ${owned} with --launch; the launched llama-server takes its model from --gguf and its plain-HTTP listen address from --url`,
    };
  }

  const model = values["--model"] ?? input.model;
  return {
    spec: {
      name: model,
      engine: "llamacpp",
      gguf_path: gguf,
      binary,
      host: hostname,
      port: Number(parsed.port),
      managed: true,
      request_model_id: model,
      extra_args: input.flags ?? [],
      quant: values["--quant"] ?? "",
      family: "",
      size_params: "",
    },
  };
}

// #517: the launch gate is the eval matrix pre-spawn gate: the artifact's
// catalog residency group from --gguf under the resolved LLAMA_CPP_MODELS, with
// --model only as the fallback when --gguf does not resolve to a catalog rel.
export function launchRefusal(model: string, gguf: string): string | null {
  return launchGateRefusal(model, gguf);
}

export function createLaunchLoadHooks(
  spec: ModelSpec,
  deps: EvalPerfLaunchDeps,
): {
  hooks: PerfSuiteLoadHooks;
  pid(): number | null;
  foreign(): boolean;
  failure(): string | null;
  teardown(): Promise<void>;
} {
  let boot: BootResult | null = null;
  let isForeign = false;
  let failureMessage: string | null = null;
  const host = spec.host;
  const port = spec.port;

  const ensure = async (): Promise<void> => {
    try {
      // Another model can take the group between cold teardown and warm launch.
      const refusal = launchRefusal(spec.name, spec.gguf_path);
      if (refusal !== null) throw new Error(refusal);

      const next = await deps.ensure(spec);
      boot = next;
      if (!next.owned) {
        isForeign = true;
        throw new Error(
          `an engine was already serving at ${host}:${String(port)} before --launch started one; cold/warm load is measured only for an engine eval perf starts`,
        );
      }
    } catch (err) {
      if (!isForeign && failureMessage === null) {
        failureMessage = err instanceof Error ? err.message : String(err);
      }
      throw err;
    }
  };

  const cold = async (): Promise<void> => {
    await ensure();
  };

  const teardown = async (): Promise<void> => {
    const current = boot;
    boot = null;
    if (current !== null) {
      await deps.teardown(current);
    }
  };

  // The runner calls beforeWarm untimed, so tearing the cold boot down stays
  // outside load_warm_ms and the warm hook brackets only the relaunch.
  const beforeWarm = teardown;

  const warm = async (): Promise<void> => {
    await ensure();
  };

  return {
    hooks: { cold, beforeWarm, warm },
    pid: () => (boot?.owned ? boot.proc?.pid : null) ?? null,
    foreign: () => isForeign,
    failure: () => failureMessage,
    teardown,
  };
}

export const LAUNCH_IO_REASON =
  "--launch relaunches the engine between the cold and warm load, so no single engine process spans the suite; per-process SSD I/O (/proc/<pid>/io) is not measured";

export const LAUNCH_SLOTS_REASON =
  "--launch starts the engine inside the perf suite, so GET /props is not probed before the run; pass --slots <n> to measure c2/c4";

export async function preflightLaunch(
  url: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  try {
    const resp = await fetchImpl(new URL("/health", url));
    const status = String(resp.status);
    return `--launch needs a free port, but something is already answering at ${url} (GET /health returned HTTP ${status})`;
  } catch {
    return null;
  }
}
