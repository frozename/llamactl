import type { LocalRoute } from "@llamactl/core/workloadRuntime";
import type {
  NodeMemSnapshot,
  SlotProgress,
  SlotProgressReading,
} from "@llamactl/fleet-supervisor";

import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { KapitsaObservation } from "../../src/workload/kapitsa-observations.js";
import type { ObservedModels } from "../../src/workload/observed-models.js";

import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

// mock.module patches live bindings process-wide. Copy the real exports before
// registering seams, then restore them for any test file loaded after this one.
const envReal = { ...(await import("@llamactl/core/env")) };
const runtimeReal = { ...(await import("@llamactl/core/workloadRuntime")) };
const fleetReal = { ...(await import("@llamactl/fleet-supervisor")) };
const kapitsaReal = { ...(await import("../../src/workload/kapitsa-observations.js")) };
const observedReal = { ...(await import("../../src/workload/observed-models.js")) };

type ResolvedEnv = ReturnType<typeof envReal.resolveEnv>;
type EngineMetricsReading = Awaited<ReturnType<typeof fleetReal.readEngineMetrics>>;

const fixture = {
  runtimeDir: "",
  runtimeRoot: "",
  routes: [] as LocalRoute[],
  workloadDirs: new Map<string, string>(),
  slots: { available: false, reason: "fixture unavailable", slots: [] } as SlotProgressReading,
  metrics: {
    available: false,
    reason: "fixture unavailable",
    metrics: {
      promptTokensTotal: null,
      predictedTokensTotal: null,
      requestsProcessing: null,
      requestsDeferred: null,
    },
  } as EngineMetricsReading,
  kapitsaObservation: null as KapitsaObservation | null,
  observedModels: { state: "unconfigured" } as ObservedModels,
  slotEndpoints: [] as string[],
  metricEndpoints: [] as string[],
  kapitsaCalls: [] as { directory: string; port: number; model: string }[],
  observedModelCalls: [] as { override: string | undefined; defaultFile: string | undefined }[],
  useRealProbes: false,
};

function resetFixture(): void {
  fixture.runtimeDir = "";
  fixture.runtimeRoot = "";
  fixture.routes = [];
  fixture.workloadDirs.clear();
  fixture.slots = { available: false, reason: "fixture unavailable", slots: [] };
  fixture.metrics = {
    available: false,
    reason: "fixture unavailable",
    metrics: {
      promptTokensTotal: null,
      predictedTokensTotal: null,
      requestsProcessing: null,
      requestsDeferred: null,
    },
  };
  fixture.kapitsaObservation = null;
  fixture.observedModels = { state: "unconfigured" };
  fixture.slotEndpoints = [];
  fixture.metricEndpoints = [];
  fixture.kapitsaCalls = [];
  fixture.observedModelCalls = [];
  fixture.useRealProbes = false;
}

const resolveEnvMock = (): ResolvedEnv =>
  ({ LOCAL_AI_RUNTIME_DIR: fixture.runtimeDir }) as unknown as ResolvedEnv;
const listLocalRoutesMock = (): LocalRoute[] => fixture.routes;
const workloadRuntimeRootMock = (): string => fixture.runtimeRoot;
const workloadRuntimeDirMock = (_resolved: unknown, key: { name: string }): string =>
  fixture.workloadDirs.get(key.name) ?? join(fixture.runtimeRoot, key.name);
const probeNodeMemMock = (): Promise<NodeMemSnapshot> =>
  Promise.resolve({
    free_mb: 1,
    active_mb: 1,
    inactive_mb: 1,
    wired_mb: 1,
    compressor_mb: 0,
    swap_in: 0,
    swap_out: 0,
  });
const readSlotProgressMock = async (
  endpoint: string,
  options?: Parameters<typeof fleetReal.readSlotProgress>[1],
): Promise<SlotProgressReading> => {
  fixture.slotEndpoints.push(endpoint);
  if (fixture.useRealProbes) return await fleetReal.readSlotProgress(endpoint, options);
  return fixture.slots;
};
const readEngineMetricsMock = async (
  endpoint: string,
  options?: Parameters<typeof fleetReal.readEngineMetrics>[1],
): Promise<EngineMetricsReading> => {
  fixture.metricEndpoints.push(endpoint);
  if (fixture.useRealProbes) return await fleetReal.readEngineMetrics(endpoint, options);
  return fixture.metrics;
};
const readKapitsaObservationMock = (
  directory: string,
  port: number,
  model: string,
): Promise<KapitsaObservation | null> => {
  fixture.kapitsaCalls.push({ directory, port, model });
  return Promise.resolve(fixture.kapitsaObservation);
};
const readObservedModelsMock = (
  override: string | undefined,
  defaultFile?: string,
): Promise<ObservedModels> => {
  fixture.observedModelCalls.push({ override, defaultFile });
  return Promise.resolve(fixture.observedModels);
};

await mock.module("@llamactl/core/env", () => ({ ...envReal, resolveEnv: resolveEnvMock }));
await mock.module("@llamactl/core/workloadRuntime", () => ({
  ...runtimeReal,
  listLocalRoutes: listLocalRoutesMock,
  workloadRuntimeDir: workloadRuntimeDirMock,
  workloadRuntimeRoot: workloadRuntimeRootMock,
}));
await mock.module("@llamactl/fleet-supervisor", () => ({
  ...fleetReal,
  probeNodeMem: probeNodeMemMock,
  readEngineMetrics: readEngineMetricsMock,
  readSlotProgress: readSlotProgressMock,
}));
await mock.module("../../src/workload/kapitsa-observations.js", () => ({
  ...kapitsaReal,
  readKapitsaObservation: readKapitsaObservationMock,
}));
await mock.module("../../src/workload/observed-models.js", () => ({
  ...observedReal,
  readObservedModels: readObservedModelsMock,
}));

const { inferenceObservations, localInferenceRoutes } =
  await import("../../src/workload/inference-observations.js");

afterAll(() => {
  void mock.module("@llamactl/core/env", () => envReal);
  void mock.module("@llamactl/core/workloadRuntime", () => runtimeReal);
  void mock.module("@llamactl/fleet-supervisor", () => fleetReal);
  void mock.module("../../src/workload/kapitsa-observations.js", () => kapitsaReal);
  void mock.module("../../src/workload/observed-models.js", () => observedReal);
});

const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
}

function useTempRuntime(): string {
  const root = mkdtempSync(join(tmpdir(), "llamactl-inference-observations-"));
  tempDirs.push(root);
  fixture.runtimeDir = join(root, "runtime");
  fixture.runtimeRoot = join(fixture.runtimeDir, "workloads");
  mkdirSync(fixture.runtimeRoot, { recursive: true });
  return root;
}

beforeEach(() => {
  resetFixture();
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function routeFor(
  workload: string,
  options: {
    engine?: LocalRoute["engine"];
    host?: string;
    kind?: LocalRoute["kind"];
    model?: string;
    port?: number;
  } = {},
): LocalRoute {
  return {
    workload,
    model: options.model ?? "fixture-model",
    host: options.host ?? "127.0.0.1",
    port: options.port ?? 18100,
    engine: options.engine ?? "omlx",
    kind: options.kind ?? "ModelHost",
    pid: 4321,
  };
}

function requireWorkload(
  observations: Awaited<ReturnType<typeof inferenceObservations>>,
  name: string,
): Awaited<ReturnType<typeof inferenceObservations>>["workloads"][number] {
  const workload = observations.workloads.find((row) => row.workload === name);
  if (workload === undefined) throw new Error(`missing workload observation for ${name}`);
  return workload;
}

function completionLine(id: string): string {
  return [
    "2026-11-25 15:29:29 [INFO] [http]",
    `request=${id}`,
    "event=completed",
    "method=POST",
    "path=/v1/chat/completions",
    "status=200",
    "duration_ms=1000",
    "outcome=completed",
    "prompt_tokens=100",
    "prefill_tokens=25",
    "generated_tokens=50",
    "ttft_ms=50",
    "prefill_tps=150",
    "decode_tps=100",
    "queue_ms=20",
    "cached_tokens=75",
  ].join(" ");
}

function writeBootLog(directory: string, lines: readonly string[]): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "modelhost.boot.log"), `${lines.join("\n")}\n`);
}

function slotFixture(count: number): SlotProgress[] {
  return Array.from({ length: count }, (_, id) => ({
    id,
    state: 0,
    processing: false,
    nPast: null,
    nDecoded: null,
    context: 4096,
  }));
}

const LIBOSMOS_MODEL = "DeepSeek-V4.1-Flash-1017-UD-IQ1_M-00001-of-00005.gguf";
const LIBOSMOS_PORT = 18300;

function libosmosRoute(name: string): LocalRoute {
  return routeFor(name, {
    engine: "libosmos",
    port: LIBOSMOS_PORT,
    model: LIBOSMOS_MODEL,
  });
}

function osmosConfig(fields: Record<string, unknown>): string {
  return JSON.stringify({ pack: "p", model: "/m/p.gguf", ...fields });
}

function writeOsmosConfig(name: string, content: string): void {
  const directory = join(fixture.runtimeRoot, name, ".osmos");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "osmos.json"), content);
}

function asFetch(
  implementation: (input: string | Request | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(implementation, { preconnect: globalThis.fetch.preconnect });
}

test("drops the partial first line when reading the 256 KiB boot-log tail", async () => {
  useTempRuntime();
  const directory = join(fixture.runtimeRoot, "tail");
  mkdirSync(directory, { recursive: true });
  const partial = completionLine("r1");
  const complete = completionLine("r2");
  const prefixBytes = 100;
  const fixed = `${"x".repeat(prefixBytes)}${partial}\n${complete}\n`;
  const targetSize = 256 * 1024 + prefixBytes;
  const paddingLength = targetSize - Buffer.byteLength(fixed) - 1;
  expect(paddingLength).toBeGreaterThan(0);
  const content = `${fixed}${"x".repeat(paddingLength)}\n`;
  expect(Buffer.byteLength(content)).toBe(targetSize);
  writeFileSync(join(directory, "modelhost.boot.log"), content);
  fixture.routes = [routeFor("tail")];

  const observations = await inferenceObservations();

  const workload = requireWorkload(observations, "tail");
  expect(workload.runs?.map((run) => run.id)).toEqual(["r2"]);
});

test("refuses boot logs outside the runtime root and symlinked boot-log files", async () => {
  const root = useTempRuntime();
  const outside = join(root, "outside-workload");
  writeBootLog(outside, [completionLine("r3")]);
  const linked = join(fixture.runtimeRoot, "linked");
  mkdirSync(linked, { recursive: true });
  symlinkSync(join(outside, "modelhost.boot.log"), join(linked, "modelhost.boot.log"));
  fixture.workloadDirs.set("escape", outside);
  fixture.routes = [routeFor("escape"), routeFor("linked")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "escape").runs).toBeNull();
  expect(requireWorkload(observations, "linked").runs).toBeNull();
});

test("R1: libosmos capacity comes from osmos.json when slots are unavailable", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-r1", osmosConfig({ max_context: 65536, parallel: 2 }));
  fixture.routes = [libosmosRoute("osmos-r1")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-r1").capacity).toEqual({ slots: 2, context: 65536 });
});

test("R2: libosmos capacity defaults an omitted parallel value to one slot", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-r2", osmosConfig({ max_context: 32768 }));
  fixture.routes = [libosmosRoute("osmos-r2")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-r2").capacity).toEqual({
    slots: 1,
    context: 32768,
  });
});

test("R3: libosmos osmos.json capacity beats the HTTP slots fallback", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-r3", osmosConfig({ max_context: 65536, parallel: 2 }));
  fixture.slots = { available: true, slots: slotFixture(1) };
  fixture.routes = [libosmosRoute("osmos-r3")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-r3").capacity).toEqual({ slots: 2, context: 65536 });
});

test("R4: libosmos max_context and parallel accept their inclusive upper limit", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-r4", osmosConfig({ max_context: 10000000, parallel: 10000000 }));
  fixture.routes = [libosmosRoute("osmos-r4")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-r4").capacity).toEqual({
    slots: 10000000,
    context: 10000000,
  });
});

test("G1: libosmos capacity is null without osmos.json when slots are unavailable", async () => {
  useTempRuntime();
  fixture.routes = [libosmosRoute("osmos-missing")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-missing").capacity).toBeNull();
});

test("G2: malformed libosmos osmos.json files leave capacity null", async () => {
  useTempRuntime();
  const variants = [
    ["non-json", "not json"],
    ["array", "[]"],
    ["missing-context", osmosConfig({ parallel: 2 })],
    ["zero-context", osmosConfig({ max_context: 0 })],
    ["negative-context", osmosConfig({ max_context: -1 })],
    ["fractional-context", osmosConfig({ max_context: 1.5 })],
    ["string-context", osmosConfig({ max_context: "65536" })],
    ["oversized-context", osmosConfig({ max_context: 10000001 })],
    ["zero-parallel", osmosConfig({ max_context: 65536, parallel: 0 })],
    ["fractional-parallel", osmosConfig({ max_context: 65536, parallel: 2.5 })],
    ["string-parallel", osmosConfig({ max_context: 65536, parallel: "2" })],
    ["oversized-parallel", osmosConfig({ max_context: 65536, parallel: 10000001 })],
  ] as const;
  for (const [suffix, content] of variants) {
    writeOsmosConfig(`osmos-invalid-${suffix}`, content);
    fixture.routes.push(libosmosRoute(`osmos-invalid-${suffix}`));
  }

  const observations = await inferenceObservations();

  for (const [suffix] of variants) {
    expect(requireWorkload(observations, `osmos-invalid-${suffix}`).capacity).toBeNull();
  }
});

test("G3: libosmos capacity refuses a symlinked osmos.json", async () => {
  const root = useTempRuntime();
  const target = join(root, "outside-osmos.json");
  writeFileSync(target, osmosConfig({ max_context: 65536, parallel: 2 }));
  const directory = join(fixture.runtimeRoot, "osmos-symlink", ".osmos");
  mkdirSync(directory, { recursive: true });
  symlinkSync(target, join(directory, "osmos.json"));
  fixture.routes = [libosmosRoute("osmos-symlink")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-symlink").capacity).toBeNull();
});

test("G4: libosmos capacity refuses a workload directory outside the runtime root", async () => {
  const root = useTempRuntime();
  const outside = join(root, "outside-libosmos");
  const directory = join(outside, ".osmos");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "osmos.json"), osmosConfig({ max_context: 65536, parallel: 2 }));
  fixture.workloadDirs.set("osmos-outside", outside);
  fixture.routes = [libosmosRoute("osmos-outside")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-outside").capacity).toBeNull();
});

test("G5: libosmos capacity refuses osmos.json at one MiB or larger", async () => {
  useTempRuntime();
  const content = osmosConfig({
    max_context: 65536,
    parallel: 2,
    title: "x".repeat(1024 * 1024),
  });
  expect(Buffer.byteLength(content)).toBeGreaterThanOrEqual(1024 * 1024);
  writeOsmosConfig("osmos-large", content);
  fixture.routes = [libosmosRoute("osmos-large")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-large").capacity).toBeNull();
});

function paddedOsmosConfig(size: number): string {
  const base = osmosConfig({ max_context: 65536, parallel: 2 });
  const content = base + " ".repeat(size - Buffer.byteLength(base));
  expect(Buffer.byteLength(content)).toBe(size);
  return content;
}

test("G5b: libosmos capacity refuses an osmos.json of exactly one MiB", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-exact-mib", paddedOsmosConfig(1 << 20));
  fixture.routes = [libosmosRoute("osmos-exact-mib")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-exact-mib").capacity).toBeNull();
});

test("R5: libosmos capacity accepts an osmos.json one byte under one MiB", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-under-mib", paddedOsmosConfig((1 << 20) - 1));
  fixture.routes = [libosmosRoute("osmos-under-mib")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-under-mib").capacity).toEqual({
    slots: 2,
    context: 65536,
  });
});

// Part of #557
test("O1: libosmos capacity refuses a .osmos dir symlinked outside the runtime root", async () => {
  const root = useTempRuntime();
  const outsideHome = join(root, "outside-osmos-home");
  mkdirSync(outsideHome, { recursive: true });
  writeFileSync(join(outsideHome, "osmos.json"), osmosConfig({ max_context: 65536, parallel: 2 }));
  const workload = join(fixture.runtimeRoot, "osmos-dirlink");
  mkdirSync(workload, { recursive: true });
  symlinkSync(outsideHome, join(workload, ".osmos"));
  fixture.routes = [libosmosRoute("osmos-dirlink")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-dirlink").capacity).toBeNull();
});

test("O2: libosmos capacity refuses a .osmos dir symlinked to another workload's .osmos", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-owner", osmosConfig({ max_context: 32768, parallel: 3 }));
  const borrower = join(fixture.runtimeRoot, "osmos-borrower");
  mkdirSync(borrower, { recursive: true });
  symlinkSync(join(fixture.runtimeRoot, "osmos-owner", ".osmos"), join(borrower, ".osmos"));
  fixture.routes = [libosmosRoute("osmos-owner"), libosmosRoute("osmos-borrower")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-borrower").capacity).toBeNull();
  expect(requireWorkload(observations, "osmos-owner").capacity).toEqual({
    slots: 3,
    context: 32768,
  });
});

test("O4: libosmos capacity refuses a .osmos dir symlinked to a workload whose name extends its own", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-ab", osmosConfig({ max_context: 32768, parallel: 3 }));
  const borrower = join(fixture.runtimeRoot, "osmos-a");
  mkdirSync(borrower, { recursive: true });
  symlinkSync(join(fixture.runtimeRoot, "osmos-ab", ".osmos"), join(borrower, ".osmos"));
  fixture.routes = [libosmosRoute("osmos-ab"), libosmosRoute("osmos-a")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-a").capacity).toBeNull();
  expect(requireWorkload(observations, "osmos-ab").capacity).toEqual({
    slots: 3,
    context: 32768,
  });
});

test("O5: libosmos capacity refuses a .osmos dir symlinked to a subdirectory of the same workload", async () => {
  useTempRuntime();
  const workload = join(fixture.runtimeRoot, "osmos-innerlink");
  const innerHome = join(workload, "inner-osmos-home");
  mkdirSync(innerHome, { recursive: true });
  writeFileSync(join(innerHome, "osmos.json"), osmosConfig({ max_context: 65536, parallel: 2 }));
  symlinkSync(innerHome, join(workload, ".osmos"));
  fixture.routes = [libosmosRoute("osmos-innerlink")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-innerlink").capacity).toBeNull();
});

test("O3: a symlinked .osmos dir falls back to the HTTP slots capacity", async () => {
  const root = useTempRuntime();
  const outsideHome = join(root, "outside-osmos-home");
  mkdirSync(outsideHome, { recursive: true });
  writeFileSync(join(outsideHome, "osmos.json"), osmosConfig({ max_context: 65536, parallel: 2 }));
  const workload = join(fixture.runtimeRoot, "osmos-dirlink");
  mkdirSync(workload, { recursive: true });
  symlinkSync(outsideHome, join(workload, ".osmos"));
  fixture.slots = { available: true, slots: slotFixture(4) };
  fixture.routes = [libosmosRoute("osmos-dirlink")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-dirlink").capacity).toEqual({
    slots: 4,
    context: 4096,
  });
});

test("H1: libosmos capacity refuses a hard-linked osmos.json", async () => {
  const root = useTempRuntime();
  const outside = join(root, "outside-osmos.json");
  writeFileSync(outside, osmosConfig({ max_context: 65536, parallel: 2 }));
  const directory = join(fixture.runtimeRoot, "osmos-hardlink", ".osmos");
  mkdirSync(directory, { recursive: true });
  linkSync(outside, join(directory, "osmos.json"));
  fixture.routes = [libosmosRoute("osmos-hardlink")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-hardlink").capacity).toBeNull();
});

test("H2: a hard-linked libosmos osmos.json falls back to HTTP slots", async () => {
  const root = useTempRuntime();
  const outside = join(root, "outside-osmos.json");
  writeFileSync(outside, osmosConfig({ max_context: 65536, parallel: 2 }));
  const directory = join(fixture.runtimeRoot, "osmos-hardlink-slots", ".osmos");
  mkdirSync(directory, { recursive: true });
  linkSync(outside, join(directory, "osmos.json"));
  fixture.slots = { available: true, slots: slotFixture(1) };
  fixture.routes = [libosmosRoute("osmos-hardlink-slots")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-hardlink-slots").capacity).toEqual({
    slots: 1,
    context: 4096,
  });
});

test("H3: a hard link whose second name was removed is read again", async () => {
  const root = useTempRuntime();
  writeOsmosConfig("osmos-relinked", osmosConfig({ max_context: 65536, parallel: 2 }));
  const config = join(fixture.runtimeRoot, "osmos-relinked", ".osmos", "osmos.json");
  const extraLink = join(root, "extra-link.json");
  linkSync(config, extraLink);
  unlinkSync(extraLink);
  fixture.routes = [libosmosRoute("osmos-relinked")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-relinked").capacity).toEqual({
    slots: 2,
    context: 65536,
  });
});

test("G8: a dangling .osmos symlink gives a null capacity (guard, passes at base)", async () => {
  useTempRuntime();
  const workload = join(fixture.runtimeRoot, "osmos-dangling");
  mkdirSync(workload, { recursive: true });
  symlinkSync(join(fixture.runtimeRoot, "missing-osmos-home"), join(workload, ".osmos"));
  fixture.routes = [libosmosRoute("osmos-dangling")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-dangling").capacity).toBeNull();
});

test("G9: a regular file named .osmos gives a null capacity (guard, passes at base)", async () => {
  useTempRuntime();
  const workload = join(fixture.runtimeRoot, "osmos-file");
  mkdirSync(workload, { recursive: true });
  writeFileSync(join(workload, ".osmos"), "not a directory");
  fixture.routes = [libosmosRoute("osmos-file")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-file").capacity).toBeNull();
});

test("G7: libosmos capacity is null when osmos.json is a directory", async () => {
  useTempRuntime();
  mkdirSync(join(fixture.runtimeRoot, "osmos-dir", ".osmos", "osmos.json"), { recursive: true });
  fixture.routes = [libosmosRoute("osmos-dir")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-dir").capacity).toBeNull();
});

test("G6: osmos.json does not set capacity for non-libosmos engines", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-omlx", osmosConfig({ max_context: 65536, parallel: 2 }));
  writeOsmosConfig("osmos-llamacpp", osmosConfig({ max_context: 65536, parallel: 2 }));
  fixture.routes = [
    routeFor("osmos-omlx", { engine: "omlx", port: LIBOSMOS_PORT, model: LIBOSMOS_MODEL }),
    routeFor("osmos-llamacpp", {
      engine: "llamacpp",
      port: LIBOSMOS_PORT,
      model: LIBOSMOS_MODEL,
    }),
  ];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-omlx").capacity).toBeNull();
  expect(requireWorkload(observations, "osmos-llamacpp").capacity).toBeNull();
});

test("falls back from the Kapitsa socket to HTTP capacity and the boot log", async () => {
  useTempRuntime();
  const directory = join(fixture.runtimeRoot, "kapitsa");
  writeBootLog(directory, [completionLine("r4")]);
  fixture.slots = { available: true, slots: slotFixture(1) };
  fixture.metrics = {
    available: true,
    metrics: {
      promptTokensTotal: null,
      predictedTokensTotal: null,
      requestsProcessing: null,
      requestsDeferred: 3,
    },
  };
  fixture.routes = [
    routeFor("kapitsa", {
      engine: "kapitsa",
      model: "kapitsa-model",
      port: 18200,
    }),
  ];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    asFetch((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.pathname).toBe("/v1/models/kapitsa-model");
      return Promise.resolve(Response.json({ active: true, slots: 7, context_length: 8192 }));
    }),
  );
  try {
    const observations = await inferenceObservations();

    const workload = requireWorkload(observations, "kapitsa");
    expect(fixture.kapitsaCalls).toEqual([{ directory, port: 18200, model: "kapitsa-model" }]);
    expect(fetchSpy.mock.calls).toHaveLength(1);
    expect(workload.source).toBeUndefined();
    expect(workload.capacity).toEqual({ slots: 7, context: 8192 });
    expect(workload.queued).toBe(3);
    expect(workload.runs?.map((run) => run.id)).toEqual(["r4"]);
  } finally {
    fetchSpy.mockRestore();
  }
});

function kapitsaModelJson(): string {
  return JSON.stringify({ active: true, slots: 7, context_length: 8192 });
}

function paddedKapitsaModel(size: number): string {
  const json = kapitsaModelJson();
  const body = `${json}${" ".repeat(size - Buffer.byteLength(json))}`;
  expect(Buffer.byteLength(body)).toBe(size);
  return body;
}

test("refuses a Kapitsa model capacity body over 64 KiB", async () => {
  useTempRuntime();
  fixture.routes = [
    routeFor("kapitsa", {
      engine: "kapitsa",
      host: "127.0.0.1",
      model: "kapitsa-model",
      port: 18200,
    }),
  ];
  const body = paddedKapitsaModel(64 * 1024 + 1);
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    asFetch((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.pathname).toBe("/v1/models/kapitsa-model");
      return Promise.resolve(
        new Response(body, { headers: { "content-type": "application/json" } }),
      );
    }),
  );
  try {
    const observations = await inferenceObservations();

    expect(requireWorkload(observations, "kapitsa").capacity).toBeNull();
    expect(fetchSpy.mock.calls).toHaveLength(1);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("accepts a Kapitsa model capacity body of exactly 64 KiB", async () => {
  useTempRuntime();
  fixture.routes = [
    routeFor("kapitsa", {
      engine: "kapitsa",
      host: "127.0.0.1",
      model: "kapitsa-model",
      port: 18200,
    }),
  ];
  const body = paddedKapitsaModel(64 * 1024);
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    asFetch((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.pathname).toBe("/v1/models/kapitsa-model");
      return Promise.resolve(
        new Response(body, { headers: { "content-type": "application/json" } }),
      );
    }),
  );
  try {
    const observations = await inferenceObservations();

    expect(requireWorkload(observations, "kapitsa").capacity).toEqual({ slots: 7, context: 8192 });
    expect(fetchSpy.mock.calls).toHaveLength(1);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("cancels an unread non-ok Kapitsa model capacity body", async () => {
  useTempRuntime();
  fixture.routes = [
    routeFor("kapitsa", {
      engine: "kapitsa",
      host: "127.0.0.1",
      model: "kapitsa-model",
      port: 18200,
    }),
  ];
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      controller.enqueue(new Uint8Array(1024));
    },
    cancel(): void {
      cancelled = true;
    },
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    asFetch((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.pathname).toBe("/v1/models/kapitsa-model");
      return Promise.resolve(new Response(stream, { status: 503 }));
    }),
  );
  try {
    const observations = await inferenceObservations();

    expect(requireWorkload(observations, "kapitsa").capacity).toBeNull();
    expect(cancelled).toBe(true);
    expect(fetchSpy.mock.calls).toHaveLength(1);
  } finally {
    fetchSpy.mockRestore();
  }
});

test.each([404, 429, 503])(
  "rejects a non-ok (%i) Kapitsa model capacity response with a valid body and cancels it",
  async (status) => {
    useTempRuntime();
    fixture.routes = [
      routeFor("kapitsa", {
        engine: "kapitsa",
        host: "127.0.0.1",
        model: "kapitsa-model",
        port: 18200,
      }),
    ];
    const bytes = new TextEncoder().encode(kapitsaModelJson());
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(bytes);
      },
      pull(controller): void {
        controller.close();
      },
      cancel(): void {
        cancelled = true;
      },
    });
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      asFetch((input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        expect(url.pathname).toBe("/v1/models/kapitsa-model");
        return Promise.resolve(
          new Response(stream, { status, headers: { "content-type": "application/json" } }),
        );
      }),
    );
    try {
      const observations = await inferenceObservations();

      expect(requireWorkload(observations, "kapitsa").capacity).toBeNull();
      expect(cancelled).toBe(true);
      expect(fetchSpy.mock.calls).toHaveLength(1);
    } finally {
      fetchSpy.mockRestore();
    }
  },
);

test("stops pulling a streamed Kapitsa model capacity body past the cap", async () => {
  useTempRuntime();
  fixture.routes = [
    routeFor("kapitsa", {
      engine: "kapitsa",
      host: "127.0.0.1",
      model: "kapitsa-model",
      port: 18200,
    }),
  ];
  const encoder = new TextEncoder();
  const json = kapitsaModelJson();
  const padding = new Uint8Array(16 * 1024).fill(32);
  let prefixSent = false;
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      if (!prefixSent) {
        prefixSent = true;
        const bytes = encoder.encode(json);
        pulled += bytes.byteLength;
        controller.enqueue(bytes);
        return;
      }
      const remaining = 4 * 1024 * 1024 - pulled;
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const chunk = remaining < padding.byteLength ? padding.subarray(0, remaining) : padding;
      pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel(): void {
      cancelled = true;
    },
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    asFetch((input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.pathname).toBe("/v1/models/kapitsa-model");
      return Promise.resolve(
        new Response(stream, { headers: { "content-type": "application/json" } }),
      );
    }),
  );
  try {
    const observations = await inferenceObservations();

    expect(requireWorkload(observations, "kapitsa").capacity).toBeNull();
    expect(pulled).toBeLessThanOrEqual(64 * 1024 + 2 * 16 * 1024 + json.length);
    expect(cancelled).toBe(true);
    expect(fetchSpy.mock.calls).toHaveLength(1);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("does not probe a non-loopback workload endpoint", async () => {
  useTempRuntime();
  fixture.useRealProbes = true;
  fixture.routes = [
    routeFor("public", {
      engine: "llamacpp",
      host: "203.0.113.10",
      kind: "ModelRun",
      port: 18123,
    }),
  ];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    asFetch(() => Promise.reject(new Error("unexpected non-loopback probe"))),
  );
  try {
    const observations = await inferenceObservations();

    const workload = requireWorkload(observations, "public");
    expect(workload.slots).toBeNull();
    expect(workload.capacity).toBeNull();
    expect(workload.queued).toBeNull();
    expect(fetchSpy.mock.calls).toHaveLength(0);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("does not fetch Kapitsa model capacity from a private non-loopback host", async () => {
  useTempRuntime();
  fixture.routes = [
    routeFor("private-kapitsa", {
      engine: "kapitsa",
      host: "192.168.1.5",
      model: "kapitsa-model",
      port: 18201,
    }),
  ];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    asFetch(() => Promise.resolve(Response.json({ active: true, slots: 7, context_length: 8192 }))),
  );
  try {
    const observations = await inferenceObservations();

    const workload = requireWorkload(observations, "private-kapitsa");
    expect(fixture.kapitsaCalls).toHaveLength(1);
    expect(fetchSpy.mock.calls).toHaveLength(0);
    expect(workload.capacity).toBeNull();
  } finally {
    fetchSpy.mockRestore();
  }
});

test("retains exactly 128 slots and suppresses a larger slot response", async () => {
  useTempRuntime();
  fixture.routes = [routeFor("slots")];
  fixture.slots = { available: true, slots: slotFixture(129) };
  expect((await inferenceObservations()).workloads[0]?.slots).toBeNull();

  fixture.slots = { available: true, slots: slotFixture(128) };
  const observations = await inferenceObservations();
  expect(requireWorkload(observations, "slots").slots).toHaveLength(128);
});

test("passes the observed-models override or runtime-root default to the reader", async () => {
  useTempRuntime();
  const defaultFile = join(fixture.runtimeDir, "observed-models.json");
  const override = join(fixture.runtimeDir, "custom-observed.json");
  setEnv("LLAMACTL_OBSERVED_MODELS_FILE", undefined);
  await inferenceObservations();
  setEnv("LLAMACTL_OBSERVED_MODELS_FILE", override);
  await inferenceObservations();

  expect(fixture.observedModelCalls).toEqual([
    { override: undefined, defaultFile },
    { override, defaultFile },
  ]);
});

// Part of #557
test("W1: libosmos capacity refuses a workload dir symlinked to another workload's dir", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-dir-owner", osmosConfig({ max_context: 32768, parallel: 3 }));
  symlinkSync(
    join(fixture.runtimeRoot, "osmos-dir-owner"),
    join(fixture.runtimeRoot, "osmos-dir-borrower"),
  );
  fixture.routes = [libosmosRoute("osmos-dir-owner"), libosmosRoute("osmos-dir-borrower")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-dir-borrower").capacity).toBeNull();
  expect(requireWorkload(observations, "osmos-dir-owner").capacity).toEqual({
    slots: 3,
    context: 32768,
  });
});

test("W2: libosmos capacity refuses a workload dir symlinked into a subdirectory of another workload", async () => {
  useTempRuntime();
  const nestedHome = join(fixture.runtimeRoot, "osmos-nest-host", "nested", ".osmos");
  mkdirSync(nestedHome, { recursive: true });
  writeFileSync(join(nestedHome, "osmos.json"), osmosConfig({ max_context: 65536, parallel: 2 }));
  symlinkSync(
    join(fixture.runtimeRoot, "osmos-nest-host", "nested"),
    join(fixture.runtimeRoot, "osmos-nest-link"),
  );
  fixture.routes = [libosmosRoute("osmos-nest-link")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-nest-link").capacity).toBeNull();
});

test("W3: a symlinked workload dir falls back to the HTTP slots capacity", async () => {
  useTempRuntime();
  writeOsmosConfig("osmos-dir-owner", osmosConfig({ max_context: 65536, parallel: 2 }));
  symlinkSync(
    join(fixture.runtimeRoot, "osmos-dir-owner"),
    join(fixture.runtimeRoot, "osmos-dir-borrower"),
  );
  fixture.slots = { available: true, slots: slotFixture(4) };
  fixture.routes = [libosmosRoute("osmos-dir-borrower")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-dir-borrower").capacity).toEqual({
    slots: 4,
    context: 4096,
  });
});

test("W4: a workloads root that is itself a symlink still reads a real workload's osmos.json", async () => {
  const root = useTempRuntime();
  const realRoot = join(root, "real-workloads");
  mkdirSync(realRoot, { recursive: true });
  symlinkSync(realRoot, join(root, "linked-workloads"));
  fixture.runtimeRoot = join(root, "linked-workloads");
  writeOsmosConfig("osmos-rooted", osmosConfig({ max_context: 65536, parallel: 2 }));
  fixture.routes = [libosmosRoute("osmos-rooted")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-rooted").capacity).toEqual({
    slots: 2,
    context: 65536,
  });
});

// Part of #557
test("C1: libosmos capacity refuses osmos.json with a key osmos-api does not know", async () => {
  useTempRuntime();
  writeOsmosConfig(
    "osmos-c1-unknown-key",
    osmosConfig({ max_context: 65536, parallel: 2, max_ctx: 4096 }),
  );
  fixture.routes = [libosmosRoute("osmos-c1-unknown-key")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-c1-unknown-key").capacity).toBeNull();
});

test("C2: libosmos capacity refuses osmos.json without a pack", async () => {
  useTempRuntime();
  writeOsmosConfig(
    "osmos-c2-missing-pack",
    JSON.stringify({ model: "/m/p.gguf", max_context: 65536, parallel: 2 }),
  );
  fixture.routes = [libosmosRoute("osmos-c2-missing-pack")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-c2-missing-pack").capacity).toBeNull();
});

test("C3: libosmos capacity refuses osmos.json without a model", async () => {
  useTempRuntime();
  writeOsmosConfig(
    "osmos-c3-missing-model",
    JSON.stringify({ pack: "p", max_context: 65536, parallel: 2 }),
  );
  fixture.routes = [libosmosRoute("osmos-c3-missing-model")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-c3-missing-model").capacity).toBeNull();
});

test("C4: libosmos capacity refuses an empty pack or model", async () => {
  useTempRuntime();
  const variants = [
    [
      "empty-pack",
      JSON.stringify({ pack: "", model: "/m/p.gguf", max_context: 65536, parallel: 2 }),
    ],
    ["empty-model", JSON.stringify({ pack: "p", model: "", max_context: 65536, parallel: 2 })],
  ] as const;
  for (const [suffix, content] of variants) {
    writeOsmosConfig(`osmos-c4-${suffix}`, content);
    fixture.routes.push(libosmosRoute(`osmos-c4-${suffix}`));
  }

  const observations = await inferenceObservations();

  for (const [suffix] of variants) {
    expect(requireWorkload(observations, `osmos-c4-${suffix}`).capacity).toBeNull();
  }
});

test("C5: libosmos capacity refuses a pack at osmos-api's 64 byte limit", async () => {
  useTempRuntime();
  writeOsmosConfig(
    "osmos-c5-long-pack",
    JSON.stringify({
      pack: "a".repeat(64),
      model: "/m/p.gguf",
      max_context: 65536,
      parallel: 2,
    }),
  );
  fixture.routes = [libosmosRoute("osmos-c5-long-pack")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-c5-long-pack").capacity).toBeNull();
});

test("C6: libosmos capacity refuses known osmos-api keys with invalid values", async () => {
  useTempRuntime();
  const variants = [
    ["no-guess-string", { no_guess: "true" }],
    ["zero-budget", { budget_gib: 0 }],
    ["negative-drafted-budget", { drafted_budget_gib: -1 }],
    ["string-budget", { budget_gib: "80" }],
    ["fractional-max-tokens", { max_tokens: 1.5 }],
    ["zero-max-tokens", { max_tokens: 0 }],
    ["oversized-max-tokens", { max_tokens: 10_000_001 }],
    ["empty-picks", { picks: "" }],
    ["numeric-drafter", { drafter: 42 }],
    ["empty-overlay", { overlay: "" }],
    ["numeric-title", { title: 7 }],
  ] as const;
  for (const [suffix, fields] of variants) {
    writeOsmosConfig(
      `osmos-c6-${suffix}`,
      osmosConfig({ max_context: 65536, parallel: 2, ...fields }),
    );
    fixture.routes.push(libosmosRoute(`osmos-c6-${suffix}`));
  }

  const observations = await inferenceObservations();

  for (const [suffix] of variants) {
    expect(requireWorkload(observations, `osmos-c6-${suffix}`).capacity).toBeNull();
  }
});

test("C7: osmos.json with an unknown key falls back to the HTTP slots capacity", async () => {
  useTempRuntime();
  writeOsmosConfig(
    "osmos-c7-unknown-key",
    osmosConfig({ max_context: 65536, parallel: 2, max_ctx: 4096 }),
  );
  fixture.slots = { available: true, slots: slotFixture(1) };
  fixture.routes = [libosmosRoute("osmos-c7-unknown-key")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-c7-unknown-key").capacity).toEqual({
    slots: 1,
    context: 4096,
  });
});

test("C8: a complete valid osmos.json yields its configured capacity (guard, passes at base)", async () => {
  useTempRuntime();
  writeOsmosConfig(
    "osmos-c8-complete-valid",
    JSON.stringify({
      pack: "a".repeat(63),
      title: "t",
      model: "/m/p.gguf",
      picks: "/m/picks.bin",
      drafter: "/m/dspark",
      overlay: "/m/overlay",
      budget_gib: 80.5,
      drafted_budget_gib: 100,
      no_guess: true,
      max_context: 65536,
      parallel: 2,
      max_tokens: 4096,
    }),
  );
  fixture.routes = [libosmosRoute("osmos-c8-complete-valid")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-c8-complete-valid").capacity).toEqual({
    slots: 2,
    context: 65536,
  });
});

test("C9: libosmos capacity accepts osmos.json paths one UTF-8 byte under osmos-api's 4096 byte limit", async () => {
  useTempRuntime();
  const atLimit = "a".repeat(4095);
  // 2047 two-byte characters plus one ASCII byte: 2048 characters, 4095 bytes.
  const multiByteAtLimit = "é".repeat(2047) + "a";
  expect(Buffer.byteLength(multiByteAtLimit, "utf8")).toBe(4095);
  const variants = [
    ["model", { model: atLimit }],
    ["model-multibyte", { model: multiByteAtLimit }],
    ["picks", { picks: atLimit }],
    ["drafter", { drafter: atLimit }],
    ["overlay", { overlay: atLimit }],
  ] as const;
  for (const [suffix, fields] of variants) {
    writeOsmosConfig(
      `osmos-c9-${suffix}`,
      osmosConfig({ max_context: 65536, parallel: 2, ...fields }),
    );
    fixture.routes.push(libosmosRoute(`osmos-c9-${suffix}`));
  }

  const observations = await inferenceObservations();

  for (const [suffix] of variants) {
    expect(requireWorkload(observations, `osmos-c9-${suffix}`).capacity).toEqual({
      slots: 2,
      context: 65536,
    });
  }
});

test("C10: libosmos capacity refuses osmos.json paths of 4096 UTF-8 bytes", async () => {
  useTempRuntime();
  const overLimit = "a".repeat(4096);
  // 2048 two-byte characters: under 4096 characters but exactly 4096 bytes.
  const multiByteOverLimit = "é".repeat(2048);
  expect(multiByteOverLimit.length).toBe(2048);
  expect(Buffer.byteLength(multiByteOverLimit, "utf8")).toBe(4096);
  const variants = [
    ["model", { model: overLimit }],
    ["model-multibyte", { model: multiByteOverLimit }],
    ["picks", { picks: overLimit }],
    ["drafter", { drafter: overLimit }],
    ["overlay", { overlay: overLimit }],
  ] as const;
  for (const [suffix, fields] of variants) {
    writeOsmosConfig(
      `osmos-c10-${suffix}`,
      osmosConfig({ max_context: 65536, parallel: 2, ...fields }),
    );
    fixture.routes.push(libosmosRoute(`osmos-c10-${suffix}`));
  }

  const observations = await inferenceObservations();

  for (const [suffix] of variants) {
    expect(requireWorkload(observations, `osmos-c10-${suffix}`).capacity).toBeNull();
  }
});

// Part of #557
test("F1: libosmos capacity refuses integral max_context, parallel and max_tokens written as float literals", async () => {
  useTempRuntime();
  // osmos-api 934b51b9: tools/api/config.c needs JSON_INT for max_context,
  // parallel and max_tokens, and src/text/json.c makes any literal with a
  // fraction or an exponent a JSON_FLOAT.
  const variants = [
    ["context-fraction", '{"pack":"p","model":"/m/p.gguf","max_context":65536.0,"parallel":2}'],
    [
      "context-lower-exponent",
      '{"pack":"p","model":"/m/p.gguf","max_context":6.5536e4,"parallel":2}',
    ],
    [
      "context-upper-exponent",
      '{"pack":"p","model":"/m/p.gguf","max_context":65536E0,"parallel":2}',
    ],
    ["parallel-fraction", '{"pack":"p","model":"/m/p.gguf","max_context":65536,"parallel":2.0}'],
    ["parallel-exponent", '{"pack":"p","model":"/m/p.gguf","max_context":65536,"parallel":2e0}'],
    [
      "max-tokens-fraction",
      '{"pack":"p","model":"/m/p.gguf","max_context":65536,"parallel":2,"max_tokens":4096.0}',
    ],
  ] as const;
  for (const [suffix, content] of variants) {
    writeOsmosConfig(`osmos-f1-${suffix}`, content);
    fixture.routes.push(libosmosRoute(`osmos-f1-${suffix}`));
  }

  const observations = await inferenceObservations();

  for (const [suffix] of variants) {
    expect(requireWorkload(observations, `osmos-f1-${suffix}`).capacity).toBeNull();
  }
});

test("F2: libosmos capacity keeps plain integer literals and float budgets", async () => {
  useTempRuntime();
  // config.c num() accepts a JSON_FLOAT for budget_gib and drafted_budget_gib;
  // a string that only looks like a float is not a number.
  writeOsmosConfig(
    "osmos-f2-valid-literals",
    '{"pack":"p","model":"/m/p.gguf","title":"max_context 65536.0","budget_gib":80.0,"drafted_budget_gib":1e2,"max_context":65536,"parallel":2,"max_tokens":4096}',
  );
  fixture.routes = [libosmosRoute("osmos-f2-valid-literals")];

  const observations = await inferenceObservations();

  expect(requireWorkload(observations, "osmos-f2-valid-literals").capacity).toEqual({
    slots: 2,
    context: 65536,
  });
});

test("engine counters are attached only when the decode guard asks for them", async () => {
  useTempRuntime();
  fixture.routes = [routeFor("chat-run", { engine: "llamacpp", kind: "ModelRun" })];
  fixture.metrics = {
    available: true,
    metrics: {
      promptTokensTotal: 10,
      predictedTokensTotal: 1000,
      predictedSecondsTotal: 10,
      requestsProcessing: 2,
      requestsDeferred: 0,
    },
  };

  const plain = requireWorkload(await inferenceObservations(), "chat-run");
  const guarded = requireWorkload(
    await inferenceObservations({ engineCounters: true }),
    "chat-run",
  );

  expect(plain).not.toHaveProperty("engineCounters");
  expect(guarded.engineCounters).toEqual({
    predictedTokens: 1000,
    predictedSeconds: 10,
    processing: 2,
  });
});

test("engine counters are absent when the engine has no metrics endpoint", async () => {
  useTempRuntime();
  fixture.routes = [routeFor("chat-run", { engine: "llamacpp", kind: "ModelRun" })];

  const observed = requireWorkload(
    await inferenceObservations({ engineCounters: true }),
    "chat-run",
  );

  expect(observed).not.toHaveProperty("engineCounters");
});

test("the guard's engine reads carry the credential for the route it names", async () => {
  useTempRuntime();
  fixture.useRealProbes = true;
  const seen: string[] = [];
  const engine = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      const authorization = request.headers.get("authorization") ?? "none";
      seen.push(`${pathname} ${authorization}`);
      if (authorization !== "Bearer fixture-engine-key") return new Response("", { status: 401 });
      if (pathname === "/slots") return Response.json([{ id: 0, is_processing: false }]);
      return new Response(
        "llamacpp:tokens_predicted_total 1000\nllamacpp:tokens_predicted_seconds_total 10\nllamacpp:requests_processing 0\nllamacpp:requests_deferred 0\n",
      );
    },
  });
  try {
    const port = engine.port ?? 0;
    fixture.routes = [routeFor("chat-run", { engine: "llamacpp", kind: "ModelRun", port })];
    const credentialFor = (route: { host: string; port: number }): string | undefined =>
      route.port === port ? "fixture-engine-key" : undefined;

    const keyed = requireWorkload(
      await inferenceObservations({ engineCounters: true, credentialFor }),
      "chat-run",
    );
    expect(keyed.slots).toHaveLength(1);
    expect(keyed.engineCounters).toEqual({
      predictedTokens: 1000,
      predictedSeconds: 10,
      processing: 0,
    });
    expect(keyed).not.toHaveProperty("unauthorized");
    expect([...seen].sort((a, b) => a.localeCompare(b))).toEqual([
      "/metrics Bearer fixture-engine-key",
      "/slots Bearer fixture-engine-key",
    ]);

    seen.length = 0;
    const refused = requireWorkload(
      await inferenceObservations({ engineCounters: true }),
      "chat-run",
    );
    expect(refused.slots).toBeNull();
    expect(refused).not.toHaveProperty("engineCounters");
    expect(refused.unauthorized).toBe(true);
    expect([...seen].sort((a, b) => a.localeCompare(b))).toEqual(["/metrics none", "/slots none"]);

    expect(requireWorkload(await inferenceObservations(), "chat-run")).not.toHaveProperty(
      "unauthorized",
    );
  } finally {
    await engine.stop(true);
  }
});

test("local inference routes expose only the workload, address and model the guard matches", () => {
  useTempRuntime();
  fixture.routes = [
    routeFor("chat-run", { kind: "ModelRun", port: 18101, model: "chat" }),
    routeFor("ipv6-host", { host: "::1", port: 18102, model: "other" }),
  ];

  expect(localInferenceRoutes()).toEqual([
    { workload: "chat-run", host: "127.0.0.1", port: 18101, model: "chat" },
    { workload: "ipv6-host", host: "::1", port: 18102, model: "other" },
  ]);
});
