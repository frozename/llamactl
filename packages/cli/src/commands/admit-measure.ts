import type { MeasuredMemoryEntry } from "@llamactl/fleet-supervisor/measured-memory";
import type { ChildProcess } from "node:child_process";

// Relative import so the worktree's measured-memory module is used directly,
// bypassing the node_modules symlink that points at the main checkout.
import { bench, catalog } from "@llamactl/core";
import { writeMeasuredMemoryCache } from "@llamactl/fleet-supervisor/measured-memory";
import {
  defaultResidencyStorePath,
  exclusiveGroupLaunchRefusal,
  residencyGroupLabelOf,
} from "@llamactl/remote";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import yaml from "yaml";

import { required } from "../required.js";
import { readFileSync, realpathSync } from "../safe-fs.js";

const MEASURE_USAGE = `llamactl admit measure — probe real RSS of a workload under load

USAGE:
  llamactl admit measure <workload-name-or-yaml-path> [flags]

Launches the workload on an ephemeral sandbox port, waits for the
server to report healthy, samples RSS over a steady-state window,
then terminates the process and writes the result to
~/.llamactl/measured-memory.json (or $LLAMACTL_MEASURED_MEMORY_PATH).

Future calls to \`llamactl admit\` automatically use the measured peak
instead of spec.resources.expectedMemoryGiB, preventing false ADMITs
caused by hand-maintained YAML underestimates.

FLAGS:
  --port=<n>                  Sandbox port (default: first free port ≥ 18000).
  --steady-state-seconds=<n>  Window over which RSS is sampled (default 30).
  --samples=<n>               RSS samples within the window (default 6).

EXIT CODES:
  0 — measurement complete; cache updated
  1 — launch or health-check failure
  2 — usage / manifest error
`;

function randomStartPort(base = 18000): number {
  const offset = Math.floor(Math.random() * 500);
  return base + offset;
}

const FREE_PORT_SEARCH_WINDOW = 1000;
const MAX_ADMIT_MEASURE_ATTEMPTS = 3;

function findFreePort(start: number): Promise<number> {
  return new Promise((resolve, reject) => {
    function tryPort(p: number): void {
      if (p > start + FREE_PORT_SEARCH_WINDOW) {
        reject(
          new Error(
            `No free port found in range ${String(start)}–${String(start + FREE_PORT_SEARCH_WINDOW)}`,
          ),
        );
        return;
      }
      const srv = createServer();
      srv.once("error", () => {
        tryPort(p + 1);
      });
      srv.listen(p, "127.0.0.1", () =>
        srv.close(() => {
          resolve(p);
        }),
      );
    }
    tryPort(start);
  });
}

async function waitForHealth(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (resp.ok) return;
    } catch {
      /* retry */
    }
    await new Promise<void>((r) => setTimeout(r, 1000));
  }
  throw new Error(`Health check timed out after ${String(timeoutMs)}ms: ${url}`);
}

function sampleRssMb(pid: number): number | null {
  // spawnSync types stdout as string when an encoding is set, but it is
  // null at runtime when the spawn itself fails — never throw here, or
  // the caller skips killGracefully and leaks the sandbox server.
  const r: { stdout: string | null } = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], {
    encoding: "utf8",
  });
  const kb = parseInt((r.stdout ?? "").trim(), 10);
  return Number.isFinite(kb) && kb > 0 ? kb / 1024 : null;
}

const ADMIT_MEASURE_MODEL_SOURCE_FLAGS: readonly string[] = [
  "-m",
  "--model",
  "-mu",
  "--model-url",
  "-hf",
  "-hfr",
  "--hf-repo",
  "-dr",
  "--docker-repo",
];
const ADMIT_MEASURE_MODEL_SOURCE_FLAG_SET = new Set(ADMIT_MEASURE_MODEL_SOURCE_FLAGS);

// #517: llama.cpp applies a model option's env var when that option is
// missing from argv. -mu, -hf and -dr are separate options from --model, and
// their values replace or redownload model.path. LLAMA_ARG_MODEL is
// overridden by the sandbox's own --model, and LLAMA_ARG_HF_FILE matters only
// together with a repo. Empty values are ignored.
const ADMIT_MEASURE_MODEL_SOURCE_ENV: readonly string[] = [
  "LLAMA_ARG_MODEL_URL",
  "LLAMA_ARG_HF_REPO",
  "LLAMA_ARG_DOCKER_REPO",
];

function modelSourceEnv(env: NodeJS.ProcessEnv): string | null {
  for (const name of ADMIT_MEASURE_MODEL_SOURCE_ENV) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0) return name;
  }
  return null;
}

function modelSourceFlagName(token: string): string {
  if (!token.startsWith("--")) return token;
  const equalsIndex = token.indexOf("=");
  const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
  return name.replaceAll("_", "-");
}

function modelSourceFlag(args: string[]): string | null {
  for (const token of args) {
    const name = modelSourceFlagName(token);
    if (ADMIT_MEASURE_MODEL_SOURCE_FLAG_SET.has(name)) return name;
  }
  return null;
}

// #517: llama.cpp keeps the last model-source flag, so a ModelRun extraArgs
// override would launch an artifact the exclusive-group gate never resolved
// and file its RSS under the wrong model key.
function modelRunModelSourceRefusal(
  kind: string | undefined,
  spec: Record<string, unknown>,
): string | null {
  if (kind !== "ModelRun") return null;
  const override = modelSourceFlag(
    stripPortHost((spec["extraArgs"] as string[] | undefined) ?? []),
  );
  if (override !== null) {
    return `admit measure: ModelRun spec.extraArgs cannot carry ${override}; the sandbox llama-server takes its model from spec.target, the artifact the #517 exclusive residency-group gate checks and the measured-memory key names`;
  }
  const inherited = modelSourceEnv(process.env);
  if (inherited !== null) {
    return `admit measure: ModelRun sandbox launch cannot inherit ${inherited} from the environment; the sandbox llama-server takes its model from spec.target, the artifact the #517 exclusive residency-group gate checks and the measured-memory key names`;
  }
  return null;
}

/** Remove --port / -p / --host and their values from an extraArgs list. */
function stripPortHost(args: string[]): string[] {
  const PAIR_FLAGS = new Set(["--port", "-p", "--host"]);
  const out: string[] = [];
  let i = 0;
  while (i < args.length) {
    const a = required(args[i]);
    if (PAIR_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("--port=") || a.startsWith("--host=")) {
      i++;
      continue;
    }
    out.push(a);
    i++;
  }
  return out;
}

function killGracefully(proc: ChildProcess): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve(false);
    }, 10_000);
    proc.on("exit", () => {
      clearTimeout(t);
      resolve(true);
    });
    proc.kill("SIGTERM");
  });
}

interface LaunchConfig {
  engineKind: "llama.cpp" | "oMLX";
  binary: string;
  launchArgs: string[];
  modelKey: string;
  healthPath: string;
  timeoutSecs: number;
  workloadName: string;
  residencyGroup?: string;
}

function admitMeasureGateRel(modelRel: string, modelsDir: string): string {
  if (!modelsDir) return modelRel;
  const canon = relative(resolve(modelsDir), resolve(join(modelsDir, modelRel)));
  if (canon === "" || canon === ".." || canon.startsWith(`..${sep}`) || isAbsolute(canon)) {
    return modelRel;
  }
  return canon;
}

function admitMeasureResidencyRels(modelRel: string, modelsDir: string): readonly string[] {
  const gateRel = admitMeasureGateRel(modelRel, modelsDir);
  return gateRel === modelRel ? [modelRel] : [gateRel, modelRel];
}

// #517: the launch path with symlinks resolved on both sides, relative to the real
// models root, or null when either side fails to resolve or the real path escapes the
// root. Same rule as evalSandboxLaunchRealRel in eval.ts and keepAliveRealRel in
// keepAlive.ts.
function admitMeasureRealRel(modelRel: string, modelsDir: string): string | null {
  if (!modelsDir) return null;
  try {
    const realRoot = realpathSync(resolve(modelsDir));
    // Resolves the rel under the models root for both the ModelRun target and
    // the ModelHost first hosted rel, the same rule as profileRealRel in
    // packages/remote/src/residency/coordinator.ts (#1466).
    const real = realpathSync(resolve(join(modelsDir, modelRel)));
    const r = relative(realRoot, real);
    return r !== "" && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r) ? r : null;
  } catch {
    return null;
  }
}

// Membership comes from the shared residency normalizer (remote
// residencyGroupLabelOf, #517) so `llamactl admit measure` sees the same group
// as the planner and the lifecycle decorator: a trimmed non-empty label wins
// even when it names an undeclared group, and a missing, blank or
// whitespace-only label hands membership to the catalog fallback. The ModelRun
// and oMLX ModelHost catalog fallbacks both canonicalize the rel under
// LLAMA_CPP_MODELS first (#517) and keep the raw spelling as a fallback, which
// matches the agent's modelhost.ts modelHostResidencyGroup and router.ts
// directStartGroupRels for ModelHost first hosted rels. Only when every lexical
// candidate misses do the ModelRun and the oMLX ModelHost branches fall back to
// the realpath of the launched file under the real models root (#517,
// admitMeasureRealRel, passed in as realRel), so a lexical row wins even when
// its residencyGroup is undefined. yaml.parse can yield non-string label
// values, and the normalizer trims what it reads, so the record is filtered to
// strings first.
function resolveResidencyGroup(
  meta: Record<string, unknown>,
  rels: readonly string[],
  realRel?: string,
): string | undefined {
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries((meta["labels"] ?? {}) as Record<string, unknown>)) {
    if (typeof value === "string") {
      labels[key] = value;
    }
  }
  const labelGroup = residencyGroupLabelOf(labels);
  if (labelGroup !== undefined) return labelGroup;
  for (const candidate of rels) {
    const entry = catalog.findByRel(candidate);
    if (entry) return entry.residencyGroup;
  }
  if (realRel !== undefined) {
    const entry = catalog.findByRel(realRel);
    if (entry) return entry.residencyGroup;
  }
  return undefined;
}

function readLaunchConfig(target: string, manifestPath: string): LaunchConfig | { error: string } {
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (err) {
    return { error: `admit measure: cannot read ${manifestPath}: ${(err as Error).message}` };
  }

  const m = yaml.parse(raw) as Record<string, unknown>;
  const kind = m["kind"] as string | undefined;
  const spec = (m["spec"] ?? {}) as Record<string, unknown>;
  const meta = (m["metadata"] ?? {}) as Record<string, unknown>;
  const workloadName = (meta["name"] as string | undefined) ?? target;

  let engineKind: "llama.cpp" | "oMLX";
  let binary: string;
  let launchArgs: string[];
  let modelKey: string;
  let healthPath: string;
  let timeoutSecs: number;
  let residencyGroup: string | undefined;
  const modelsDir = process.env["LLAMA_CPP_MODELS"] ?? "";

  const modelSourceRefusal = modelRunModelSourceRefusal(kind, spec);
  if (modelSourceRefusal !== null) return { error: modelSourceRefusal };

  if (kind === "ModelRun") {
    engineKind = "llama.cpp";
    binary = (spec["binary"] as string | undefined) ?? "llama-server";
    const targetSpec = (spec["target"] ?? {}) as Record<string, unknown>;
    const modelRel = (targetSpec["value"] as string | undefined) ?? "";
    const resolvedModel = modelsDir ? `${modelsDir}/${modelRel}` : modelRel;
    modelKey = `${modelRel}::`;
    const extraArgs = stripPortHost((spec["extraArgs"] as string[] | undefined) ?? []);
    launchArgs = ["--model", resolvedModel, ...extraArgs];
    healthPath = "/health";
    timeoutSecs = (spec["timeoutSeconds"] as number | undefined) ?? 60;
    // #517: the ModelRun branch launches `${modelsDir}/${modelRel}`, so when
    // no lexical candidate has a catalog row the group comes from the row for
    // the symlink-resolved rel of that same file; a lexical row decides even
    // when its residencyGroup is undefined.
    residencyGroup = resolveResidencyGroup(
      meta,
      admitMeasureResidencyRels(modelRel, modelsDir),
      admitMeasureRealRel(modelRel, modelsDir) ?? undefined,
    );
  } else if (kind === "ModelHost") {
    const engine = spec["engine"] as string | undefined;
    if (engine !== "omlx") {
      return { error: `admit measure: unsupported ModelHost engine '${engine ?? "none"}'` };
    }
    engineKind = "oMLX";
    binary = (spec["binary"] as string | undefined) ?? "";
    if (!binary) {
      return { error: "admit measure: ModelHost spec.binary is required" };
    }
    const hostedModels = (spec["hostedModels"] as Record<string, unknown>[] | undefined) ?? [];
    const modelRel = (hostedModels[0]?.["rel"] as string | undefined) ?? "";
    modelKey = `${modelRel}::`;
    const extraArgs = stripPortHost((spec["extraArgs"] as string[] | undefined) ?? []);
    launchArgs = ["serve", modelRel, ...extraArgs];
    healthPath = "/v1/models";
    timeoutSecs = (spec["timeoutSeconds"] as number | undefined) ?? 60;
    // #517: same realpath fallback as the ModelRun branch, for the first hosted rel.
    residencyGroup = resolveResidencyGroup(
      meta,
      admitMeasureResidencyRels(modelRel, modelsDir),
      admitMeasureRealRel(modelRel, modelsDir) ?? undefined,
    );
  } else {
    return { error: `admit measure: unsupported manifest kind '${kind ?? "none"}'` };
  }

  return {
    engineKind,
    binary,
    launchArgs,
    modelKey,
    healthPath,
    timeoutSecs,
    workloadName,
    ...(residencyGroup !== undefined ? { residencyGroup } : {}),
  };
}

function isValidPort(port: number | undefined): boolean {
  if (port === undefined) return true;
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isValidWorkloadName(target: string): boolean {
  if (target.endsWith(".yaml")) return true;
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(target) && !target.includes("..");
}

interface MeasureFlags {
  overridePort: number | undefined;
  steadyStateSecs: number;
  samples: number;
}

function parseMeasureFlags(args: string[]): MeasureFlags {
  let overridePort: number | undefined;
  let steadyStateSecs = 30;
  let samples = 6;

  for (const raw of args) {
    if (raw.startsWith("--port=")) {
      overridePort = parseInt(raw.slice("--port=".length), 10);
    } else if (raw.startsWith("--steady-state-seconds=")) {
      steadyStateSecs = parseInt(raw.slice("--steady-state-seconds=".length), 10);
    } else if (raw.startsWith("--samples=")) {
      samples = parseInt(raw.slice("--samples=".length), 10);
    }
  }

  return { overridePort, steadyStateSecs, samples };
}

function tailCapturedStderr(stderr: string): string {
  const lines = stderr.trim().split("\n").filter(Boolean);
  if (lines.length <= 0) return "";
  return lines.slice(-Math.min(8, lines.length)).join("\n");
}

async function awaitSandboxHealth(
  proc: ChildProcess,
  pid: number,
  healthUrl: string,
  timeoutSecs: number,
  hasExited: () => boolean,
): Promise<{ healthy: boolean; exitedBeforeHealth: boolean }> {
  try {
    process.stdout.write(
      `waiting for health at ${healthUrl} (pid ${String(pid)}, timeout ${String(timeoutSecs)}s)...\n`,
    );
    await waitForHealth(healthUrl, timeoutSecs * 1000);
    return { healthy: true, exitedBeforeHealth: false };
  } catch (err) {
    console.error(`admit measure: ${(err as Error).message}`);
    proc.kill("SIGKILL");
    return { healthy: false, exitedBeforeHealth: hasExited() };
  }
}

async function runMeasureAttempt(
  config: LaunchConfig,
  port: number,
  steadyStateSecs: number,
  samples: number,
): Promise<
  | { kind: "success" }
  | { kind: "retry"; error: string; stderrTail: string }
  | { kind: "failure"; error: string; stderrTail: string }
> {
  const healthUrl = `http://127.0.0.1:${String(port)}${config.healthPath}`;
  const cmdArgs = [...config.launchArgs, "--port", String(port), "--host", "127.0.0.1"];

  process.stdout.write(`launching: ${config.binary} ... --port ${String(port)}\n`);

  let stderr = "";
  const lease: bench.BenchLease = {};
  const refusal = exclusiveGroupLaunchRefusal(
    {
      id: config.workloadName,
      group: config.residencyGroup,
      storePath: defaultResidencyStorePath(),
    },
    lease,
  );
  if (refusal) return { kind: "failure", error: `admit measure: ${refusal}`, stderrTail: "" };
  const proc = bench.spawnWithBenchLease(lease, () =>
    spawn(config.binary, cmdArgs, {
      stdio: ["ignore", "ignore", "pipe"],
      detached: false,
    }),
  );
  const pid = proc.pid;
  if (pid === undefined) {
    return {
      kind: "failure",
      error: "admit measure: failed to spawn process (no PID)",
      stderrTail: "",
    };
  }

  proc.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const exitedEarly = { value: false };
  proc.once("exit", () => {
    exitedEarly.value = true;
  });
  const hasExitedEarly = (): boolean => exitedEarly.value;

  const { healthy, exitedBeforeHealth } = await awaitSandboxHealth(
    proc,
    pid,
    healthUrl,
    config.timeoutSecs,
    hasExitedEarly,
  );
  if (!healthy) {
    if (exitedBeforeHealth) {
      return {
        kind: "retry",
        error: "admit measure: process exited before health check passed",
        stderrTail: tailCapturedStderr(stderr),
      };
    }
    return {
      kind: "failure",
      error: "admit measure: health check failed",
      stderrTail: tailCapturedStderr(stderr),
    };
  }

  process.stdout.write(
    `sampling RSS over ${String(steadyStateSecs)}s (${String(samples)} samples)...\n`,
  );
  const intervalMs = Math.max(1000, Math.round((steadyStateSecs * 1000) / Math.max(samples, 1)));
  const rssSamples = await collectRssSamples(pid, samples, intervalMs, hasExitedEarly);

  process.stdout.write("terminating sandbox...\n");
  const cleanExit = await killGracefully(proc);
  if (!cleanExit) console.warn("admit measure: process did not exit cleanly (SIGKILL sent)");

  if (rssSamples.length === 0) {
    return {
      kind: "failure",
      error: "admit measure: no RSS samples collected (process may have exited too early)",
      stderrTail: tailCapturedStderr(stderr),
    };
  }

  const rssMeanMb = rssSamples.reduce((a, b) => a + b, 0) / rssSamples.length;
  const rssPeakMb = Math.max(...rssSamples);

  const entry: MeasuredMemoryEntry = {
    workloadName: config.workloadName,
    measuredAt: new Date().toISOString(),
    rssMeanMb,
    rssPeakMb,
    sampleCount: rssSamples.length,
    engineKind: config.engineKind,
    binary: config.binary,
  };

  writeMeasuredMemoryCache(config.modelKey, entry);

  const cachePath =
    process.env["LLAMACTL_MEASURED_MEMORY_PATH"] ?? "~/.llamactl/measured-memory.json";
  process.stdout.write(`\nmeasured: ${config.workloadName}\n`);
  process.stdout.write(`  model key:  ${config.modelKey}\n`);
  process.stdout.write(`  peak RSS:   ${rssPeakMb.toFixed(1)} MiB\n`);
  process.stdout.write(`  mean RSS:   ${rssMeanMb.toFixed(1)} MiB\n`);
  process.stdout.write(`  samples:    ${String(rssSamples.length)}\n`);
  process.stdout.write(`  cached:     ${cachePath}\n`);

  return { kind: "success" };
}

async function collectRssSamples(
  pid: number,
  samples: number,
  intervalMs: number,
  hasExitedEarly: () => boolean,
): Promise<number[]> {
  const rssSamples: number[] = [];
  for (let i = 0; i < samples; i++) {
    if (i > 0) await new Promise<void>((r) => setTimeout(r, intervalMs));
    if (hasExitedEarly()) break;
    const rss = sampleRssMb(pid);
    if (rss !== null) rssSamples.push(rss);
  }
  return rssSamples;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- keep all admission retry orchestration in one place
export async function runAdmitMeasure(args: string[]): Promise<number> {
  const target = args[0];
  if (!target || target === "--help" || target === "-h") {
    process.stdout.write(`${MEASURE_USAGE}\n`);
    return target ? 0 : 2;
  }

  const { overridePort, steadyStateSecs, samples } = parseMeasureFlags(args.slice(1));

  if (!isValidPort(overridePort)) {
    console.error(
      `admit measure: invalid --port value (must be a positive integer 1–65535, got: ${String(overridePort)})`,
    );
    return 2;
  }

  if (!isValidWorkloadName(target)) {
    console.error(`admit measure: invalid workload name: ${target}`);
    return 2;
  }

  const manifestPath = target.endsWith(".yaml") ? target : `templates/workloads/${target}.yaml`;
  const config = readLaunchConfig(target, manifestPath);
  if ("error" in config) {
    console.error(config.error);
    return 2;
  }

  const maxAttempts = overridePort === undefined ? MAX_ADMIT_MEASURE_ATTEMPTS : 1;
  let attempt = 0;

  while (attempt < maxAttempts) {
    attempt += 1;
    // #517: every retry spawns a fresh sandbox engine and a peer may take the
    // exclusive group between attempts, so re-check the gate before each spawn.
    const refusal = exclusiveGroupLaunchRefusal({
      id: config.workloadName,
      group: config.residencyGroup,
      storePath: defaultResidencyStorePath(),
    });
    if (refusal !== null) {
      console.error(`admit measure: ${refusal}`);
      return 1;
    }
    const scanStart = overridePort ?? randomStartPort(18000);
    let port: number;
    try {
      port = overridePort ?? (await findFreePort(scanStart));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`admit measure: ${message}`);
      if (overridePort === undefined && attempt < maxAttempts) {
        continue;
      }
      return 1;
    }

    const result = await runMeasureAttempt(config, port, steadyStateSecs, samples);
    if (result.kind === "success") return 0;

    console.error(result.error);
    if (result.stderrTail) {
      console.error("  launch stderr (tail):");
      console.error(result.stderrTail);
    }

    if (result.kind === "retry" && attempt < maxAttempts && overridePort === undefined) {
      continue;
    }

    return 1;
  }

  return 1;
}
