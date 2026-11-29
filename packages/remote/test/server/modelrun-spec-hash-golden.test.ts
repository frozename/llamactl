// #806 phase 2: same-spec ModelRun re-start adopts only when the sidecar specHash matches, so pin
// the hash computeServerSpecHash writes end to end through the real startServer; complements the
// ModelHost golden pins in packages/remote/test/workload/modelhost-schema.test.ts

import { afterAll, beforeAll, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { defaultModeForRel, machineLabel } from "../../../core/src/bench/mode.js";
import { benchProfileFile } from "../../../core/src/bench/store.js";
import { resolveBuildId } from "../../../core/src/build.js";
import { ctxForModel } from "../../../core/src/ctx.js";
import { resolveEnv } from "../../../core/src/env.js";
import {
  readServerState,
  startServer,
  type StartServerOptions,
  stopServer,
} from "../../../core/src/server.js";
import { reapFakeProcesses } from "../../../core/test/fake-process-reaper.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import {
  baseEnv,
  ephemeralPort,
  type FixtureDirs,
  isProcessAlive,
  killQuiet,
  makeFixtureDirs,
  waitFor,
} from "../fixtures/engine-survival-helpers.js";

const MODEL_ID = "survival-model.gguf";
const TARGET_REL = "survival/survival-model.gguf";
const HASH_FIELDS = [
  "rel",
  "modelPath",
  "skipTuned",
  "tunedProfile",
  "alias",
  "extraArgs",
  "host",
  "port",
  "binary",
];

let scratchRoot = "";
const enginePids = new Set<number>();
const savedEnv = new Map<string, string | undefined>();

beforeAll(() => {
  scratchRoot = mkdtempSync(join(tmpdir(), "llamactl-modelrun-spec-hash-golden-"));
  savedEnv.set("FAKE_SURVIVAL_MODEL_ID", process.env["FAKE_SURVIVAL_MODEL_ID"]);
  process.env["FAKE_SURVIVAL_MODEL_ID"] = MODEL_ID;
});

afterAll(async () => {
  const saved = [...savedEnv];
  const cleared = saved.filter(([, value]) => value === undefined).map(([key]) => key);
  if (cleared.length > 0) {
    process.env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !cleared.includes(key)),
    );
  }
  for (const [key, value] of saved) {
    if (value !== undefined) process.env[key] = value;
  }
  for (const pid of enginePids) {
    killQuiet(pid);
  }
  let survivors: Awaited<ReturnType<typeof reapFakeProcesses>>;
  try {
    survivors = await reapFakeProcesses({ scratch: scratchRoot, pids: [...enginePids] });
  } finally {
    if (scratchRoot !== "") {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }
  expect(survivors).toEqual([]);
}, 60_000);

interface GoldenRun {
  readonly dirs: FixtureDirs;
  readonly port: number;
  readonly hash: string;
  readonly pid: number;
  readonly resolved: ReturnType<typeof resolveEnv>;
}

// The binary startServer resolves for a start that passes no `binary`:
// launchSpecHashFields hashes target.bin, which resolveAndValidateTarget sets
// to join(LLAMA_CPP_BIN, "llama-server").
function binaryFor(dirs: FixtureDirs): string {
  return join(dirs.binDir, "llama-server");
}

// Fill the golden template's machine-specific placeholders, JSON-escaping each
// value the way computeServerSpecHash embeds it in the stringified object.
function goldenHash(template: string, run: GoldenRun): string {
  return template
    .replaceAll("<MODELS>", JSON.stringify(run.dirs.modelsDir).slice(1, -1))
    .replaceAll("<BIN>", JSON.stringify(binaryFor(run.dirs)).slice(1, -1))
    .replaceAll("<PORT>", JSON.stringify(String(run.port)).slice(1, -1));
}

function parseHash(hash: string): Record<string, unknown> {
  return JSON.parse(hash) as Record<string, unknown>;
}

// A fresh fixture launched through the real startServer, with the specHash read
// back out of the sidecar that launch wrote. `prepare` runs after the model
// file exists and before the start, so a tuned-profile row is visible to the
// resolution the hash records.
async function startGoldenRun(
  name: string,
  caseOpts: Partial<StartServerOptions> = {},
  prepare?: (resolved: ReturnType<typeof resolveEnv>) => void,
): Promise<GoldenRun> {
  const dirs = makeFixtureDirs(scratchRoot);
  const port = ephemeralPort();
  const env = baseEnv(dirs, port);
  writeFileSync(join(dirs.modelsDir, "survival", "survival-model.gguf"), "");
  const resolved = resolveEnv(env);
  if (prepare !== undefined) prepare(resolved);

  const result = await startServer({
    key: { name },
    target: TARGET_REL,
    endpoint: { host: "127.0.0.1", port },
    timeoutSeconds: 30,
    env,
    ...caseOpts,
  });
  expect(result.ok).toBe(true);
  if (result.pid === null) {
    throw new Error(`startServer returned no pid: ${result.error ?? ""}`);
  }
  enginePids.add(result.pid);

  const specHash = readServerState({ name }, resolved)?.specHash;
  if (typeof specHash !== "string") throw new Error("launch wrote no sidecar specHash");

  return { dirs, port, hash: specHash, pid: result.pid, resolved };
}

async function stopGoldenRun(name: string, run: GoldenRun): Promise<void> {
  await stopServer({ key: { name }, resolved: run.resolved, graceSeconds: 5 });
  await waitFor(() => !isProcessAlive(run.pid), "engine exit", 10_000);
}

// A bench-profiles row pinning `profile` for the fixture rel, written the same
// way engine-adopt-modelrun.test.ts's writeBenchRow does.
function writeBenchRow(resolved: ReturnType<typeof resolveEnv>, profile: string): void {
  const row = [
    machineLabel(resolved),
    TARGET_REL,
    defaultModeForRel(TARGET_REL, resolved),
    ctxForModel(TARGET_REL, resolved),
    resolveBuildId(resolved),
    profile,
    "1",
    "1",
    "2026-01-01T00:00:00.000Z",
  ];
  const file = benchProfileFile(resolved);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${row.join("\t")}\n`);
}

test("minimal ModelRun launch hashes to the golden spec", async () => {
  const name = "mr-golden-minimal";
  const run = await startGoldenRun(name, { skipTuned: true });

  // Kills: dropping any hashed field, reordering the serialized keys, hashing
  // the requested profile rather than the resolved one (null here), keeping
  // the env alias in the hash, hashing extraArgs as a joined string, emitting
  // the port as a number, or pulling the readiness probe, env or apiKeyRef
  // into the same blob.
  expect(run.hash).toBe(
    goldenHash(
      '{"rel":"survival/survival-model.gguf","modelPath":"<MODELS>/survival/survival-model.gguf","skipTuned":true,"tunedProfile":null,"alias":"local","extraArgs":[],"host":"127.0.0.1","port":"<PORT>","binary":"<BIN>"}',
      run,
    ),
  );
  const parsed = parseHash(run.hash);
  expect(Object.keys(parsed)).toEqual(HASH_FIELDS);
  expect(typeof parsed["port"]).toBe("string");

  await stopGoldenRun(name, run);
}, 90_000);

test("ModelRun launch with an explicit alias hashes to the golden spec", async () => {
  const name = "mr-golden-alias";
  const extraArgs = ["--alias", "golden-alias", "--ctx-size", "4096"];
  const run = await startGoldenRun(name, { skipTuned: true, extraArgs });

  // Kills: hashing the env alias while argv already carries the caller's own
  // --alias (so the hash no longer mirrors what launchBackground spawns), and
  // sorting, de-duplicating, joining or dropping extraArgs rather than hashing
  // them verbatim in the given order.
  expect(run.hash).toBe(
    goldenHash(
      '{"rel":"survival/survival-model.gguf","modelPath":"<MODELS>/survival/survival-model.gguf","skipTuned":true,"tunedProfile":null,"alias":null,"extraArgs":["--alias","golden-alias","--ctx-size","4096"],"host":"127.0.0.1","port":"<PORT>","binary":"<BIN>"}',
      run,
    ),
  );
  const parsed = parseHash(run.hash);
  expect(Object.keys(parsed)).toEqual(HASH_FIELDS);
  expect(parsed["alias"]).toBe(null);
  expect(parsed["extraArgs"]).toEqual(extraArgs);

  await stopGoldenRun(name, run);
}, 90_000);

test("ModelRun launch with a resolved tuned profile hashes to the golden spec", async () => {
  const name = "mr-golden-tuned";
  const run = await startGoldenRun(name, { skipTuned: false }, (resolved) => {
    writeBenchRow(resolved, "throughput");
  });

  // Kills: hashing only `skipTuned` so a bench-table change is adopted instead
  // of applied, hashing the requested profile name rather than the resolved
  // one, or letting the tuned lookup leak into a skipTuned launch (the two
  // minimal cases above pin skipTuned:true with tunedProfile:null).
  expect(run.hash).toBe(
    goldenHash(
      '{"rel":"survival/survival-model.gguf","modelPath":"<MODELS>/survival/survival-model.gguf","skipTuned":false,"tunedProfile":"throughput","alias":"local","extraArgs":[],"host":"127.0.0.1","port":"<PORT>","binary":"<BIN>"}',
      run,
    ),
  );
  const parsed = parseHash(run.hash);
  expect(Object.keys(parsed)).toEqual(HASH_FIELDS);
  expect(parsed["skipTuned"]).toBe(false);
  expect(parsed["tunedProfile"]).toBe("throughput");

  await stopGoldenRun(name, run);
}, 90_000);
