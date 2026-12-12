// #517 DF-03 batch 104: catalog-backed residency membership must canonicalize
// non-escaping hosted-model rel spellings before lookup, then fall back to the
// raw spelling for custom rows. These cases share the fake-osmos hermetic
// harness with modelhost-residency-guard.test.ts so a RED failure still stops
// every spawned sidecar and removes its fresh mkdtemp root.

import { afterAll, afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { PidIdentityDeps } from "../../../core/src/pidIdentity.js";
import type { ModelHostManifest } from "../../src/workload/modelhost-schema.js";

import { reapFakeProcesses } from "../../../core/test/fake-process-reaper.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../../src/safe-fs.js";
import {
  startModelHost,
  type StartModelHostOptions,
  type StartModelHostResult,
  stopModelHost,
} from "../../src/server/modelhost.js";
import { modelHostPath, saveModelHost } from "../../src/workload/modelhost-store.js";
import { type LoadedModelHostTemplate, loadModelHostTemplate } from "../workload/template-arms.js";

const NAME_A = "libosmos-ds41-ud-iq1m";
const NAME_B = "libosmos-ds41-ud-iq1s";
const TEMPLATE_A = "libosmos-ds41-ud-iq1m-z13.yaml";
const TEMPLATE_B = "libosmos-ds41-ud-iq1s-z13.yaml";
const RESIDENCY_LABEL = "llamactl.io/residency-group";
const GROUP = "z13-large-gpu";

const fakeOsmsApi = join(import.meta.dir, "..", "fixtures", "fake-osmos-api.ts");
const spawnedPids = new Set<number>();
const roots = new Set<string>();

function newRoot(): string {
  const created = mkdtempSync(join(tmpdir(), "llamactl-residency-guard-"));
  roots.add(created);
  return created;
}

// Backstop for fakes that outlive their test: afterEach covers the
// just-finished test, afterAll covers a start that returned ok after the
// finally's stop window.
// A fake the reaper could not take down fails the file.
async function reapAllRoots(): Promise<void> {
  expect(await reapFakeProcesses({ scratch: [...roots], pids: [...spawnedPids] })).toEqual([]);
}

afterEach(async () => {
  await reapAllRoots();
});

afterAll(async () => {
  await reapAllRoots();
});

interface ArmTemplates {
  a: LoadedModelHostTemplate;
  b: LoadedModelHostTemplate;
}

let templates: ArmTemplates | null = null;

function armTemplates(): ArmTemplates {
  templates ??= {
    a: loadModelHostTemplate(TEMPLATE_A),
    b: loadModelHostTemplate(TEMPLATE_B),
  };
  return templates;
}

interface TestRoot {
  root: string;
  modelsDir: string;
  runtimeDir: string;
  workloadsDir: string;
  env: NodeJS.ProcessEnv;
  wrapper: string;
  portA: number;
  portB: number;
}

async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () =>
    Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") }),
  );
  const ports = servers.map((server) => server.port ?? 0);
  await Promise.all(servers.map((server) => server.stop()));
  return ports;
}

// argv0 must read as osmos-api to the pid-identity argv0 check, so the
// wrapper execs the bun binary under that name (modelhost-libosmos.test.ts
// pattern). Both templates' hostedModels rels need an existing file under
// the models dir or libosmos prepareLaunch refuses the launch.
async function setupRoot(root: string, arms: ArmTemplates): Promise<TestRoot> {
  const modelsDir = join(root, "models");
  const runtimeDir = join(root, "runtime");
  const workloadsDir = join(root, "workloads");
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(workloadsDir, { recursive: true });

  const wrapper = join(binDir, "osmos-api");
  writeFileSync(
    wrapper,
    `#!/bin/bash\nexec -a osmos-api "${process.execPath}" "${fakeOsmsApi}" "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(binDir, "osmos-serve"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  for (const template of [arms.a, arms.b]) {
    for (const hosted of template.manifest.spec.hostedModels) {
      const file = join(modelsDir, hosted.rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
  }

  const [portA = 0, portB = 0] = await freePorts(2);
  return {
    root,
    modelsDir,
    runtimeDir,
    workloadsDir,
    env: {
      ...process.env,
      LLAMACTL_MODELS_DIR: modelsDir,
      LLAMA_CPP_MODELS: modelsDir,
    },
    wrapper,
    portA,
    portB,
  };
}

async function stopBoth(root: string): Promise<void> {
  const runtimeDir = join(root, "runtime");
  await Promise.all([
    stopModelHost({ key: { name: NAME_A }, runtimeDir }).catch(() => undefined),
    stopModelHost({ key: { name: NAME_B }, runtimeDir }).catch(() => undefined),
  ]);
}

function startManifest(
  template: LoadedModelHostTemplate,
  opts: { port: number; binary: string; residencyGroup?: string | null; rel?: string },
): Record<string, unknown> {
  const spec = template.manifest.spec;
  const labels = { ...(template.manifest.metadata.labels ?? {}) };
  if (opts.residencyGroup === null) {
    Reflect.deleteProperty(labels, RESIDENCY_LABEL);
  } else if (opts.residencyGroup !== undefined) {
    labels[RESIDENCY_LABEL] = opts.residencyGroup;
  }
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: { name: template.manifest.metadata.name, labels },
    spec: {
      ...spec,
      hostedModels: spec.hostedModels.map((hosted, index) =>
        index === 0 && opts.rel !== undefined ? { ...hosted, rel: opts.rel } : hosted,
      ),
      node: "local",
      enabled: true,
      binary: opts.binary,
      endpoint: { host: "127.0.0.1", port: opts.port },
      extraArgs: ["--max-context", "65536", "--no-guess"],
    },
  };
}

type CatalogGroupOf = (rel: string) => string | undefined;

function startHost(
  ctx: TestRoot,
  template: LoadedModelHostTemplate,
  port: number,
  extra?: {
    identity?: PidIdentityDeps;
    probeReady?: StartModelHostOptions["probeReady"];
    residencyGroup?: string | null;
    catalogGroupOf?: CatalogGroupOf;
    rel?: string;
  },
): Promise<StartModelHostResult> {
  const options: StartModelHostOptions = {
    key: { name: template.manifest.metadata.name },
    runtimeDir: ctx.runtimeDir,
    workloadsDir: ctx.workloadsDir,
    env: ctx.env,
    manifest: startManifest(template, {
      port,
      binary: ctx.wrapper,
      ...(extra?.residencyGroup !== undefined ? { residencyGroup: extra.residencyGroup } : {}),
      ...(extra?.rel !== undefined ? { rel: extra.rel } : {}),
    }),
    ...(extra?.identity !== undefined ? { identity: extra.identity } : {}),
    ...(extra?.probeReady !== undefined ? { probeReady: extra.probeReady } : {}),
    ...(extra?.catalogGroupOf !== undefined ? { catalogGroupOf: extra.catalogGroupOf } : {}),
  };
  return startModelHost(options);
}

function residencyConflict(result: StartModelHostResult): unknown {
  return (result as unknown as Record<string, unknown>)["residencyConflict"];
}

function recordPid(result: StartModelHostResult): void {
  if (result.pid !== null) spawnedPids.add(result.pid);
}

function firstHostedRel(template: LoadedModelHostTemplate): string {
  const rel = template.manifest.spec.hostedModels[0]?.rel;
  expect(typeof rel).toBe("string");
  if (rel === undefined) throw new Error("template must declare a hosted model rel");
  return rel;
}

function dot(rel: string): string {
  return `./${rel}`;
}

function dbl(rel: string): string {
  return rel.replace("/", "//");
}

function dd(rel: string): string {
  const slash = rel.indexOf("/");
  const firstSegment = slash === -1 ? rel : rel.slice(0, slash);
  return `${firstSegment}/../${rel}`;
}

function expectRunningRefusal(result: StartModelHostResult, workloadsDir: string): void {
  expect(result.ok).toBe(false);
  expect(result.pid).toBeNull();
  expect(residencyConflict(result)).toEqual({
    group: GROUP,
    host: NAME_A,
    state: "Running",
  });
  expect(existsSync(modelHostPath(NAME_B, workloadsDir))).toBe(false);
}

async function expectBuiltinCandidateRefusal(spell: (rel: string) => string): Promise<void> {
  const arms = armTemplates();
  const root = newRoot();
  const previousCatalogFile = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(root, "missing-custom-catalog.tsv");
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: spell(relB),
    });
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    if (previousCatalogFile === undefined) {
      Reflect.deleteProperty(process.env, "LOCAL_AI_CUSTOM_CATALOG_FILE");
    } else {
      process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = previousCatalogFile;
    }
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}

test("N1: dot-spelled builtin rel uses canonical catalog membership on the candidate", async () => {
  await expectBuiltinCandidateRefusal(dot);
}, 60_000);

test("N2: double-slash builtin rel uses canonical catalog membership on the candidate", async () => {
  await expectBuiltinCandidateRefusal(dbl);
}, 60_000);

test("N3: dotdot-normalizing builtin rel uses canonical catalog membership on the candidate", async () => {
  await expectBuiltinCandidateRefusal(dd);
}, 60_000);

test("N4: dot-spelled builtin rel uses canonical catalog membership on the peer", async () => {
  const arms = armTemplates();
  const root = newRoot();
  const previousCatalogFile = process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"];
  process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = join(root, "missing-custom-catalog.tsv");
  try {
    const ctx = await setupRoot(root, arms);
    const relA = firstHostedRel(arms.a);

    const resultA = await startHost(ctx, arms.a, ctx.portA, {
      residencyGroup: null,
      rel: dot(relA),
    });
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB);
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    if (previousCatalogFile === undefined) {
      Reflect.deleteProperty(process.env, "LOCAL_AI_CUSTOM_CATALOG_FILE");
    } else {
      process.env["LOCAL_AI_CUSTOM_CATALOG_FILE"] = previousCatalogFile;
    }
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("N5: canonical catalog lookup precedes the raw custom-row fallback", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const spelled = dot(relB);
    const calls: string[] = [];

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: spelled,
      catalogGroupOf: (rel) => {
        calls.push(rel);
        return undefined;
      },
    });
    recordPid(resultB);

    expect(resultB.ok).toBe(true);
    expect(calls).toEqual([relB, spelled]);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("N6: a canonical catalog row wins over a raw custom-row fallback", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const spelled = dot(relB);

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: spelled,
      catalogGroupOf: (rel) => {
        if (rel === relB) return GROUP;
        if (rel === spelled) return "other-group";
        return undefined;
      },
    });
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("K1: raw custom-row fallback still applies when the canonical row is absent", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const spelled = dot(relB);

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: spelled,
      catalogGroupOf: (rel) => (rel === spelled ? GROUP : undefined),
    });
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// A stored peer whose rel does not canonicalise to a non-escaping, non-empty
// path under the models root must reach the catalog by its raw spelling only.
// Each rel here changes under normalisation, so dropping the matching guard in
// residencyGateRel would add a canonical lookup and fail the calls assertion.
async function expectRawOnlyPeerLookup(storedRel: (relA: string) => string): Promise<void> {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const rawRel = storedRel(firstHostedRel(arms.a));
    const hostedA = arms.a.manifest.spec.hostedModels[0];
    expect(hostedA).toBeDefined();
    if (hostedA === undefined) throw new Error("template A must declare a hosted model");
    const labels = { ...(arms.a.manifest.metadata.labels ?? {}) };
    Reflect.deleteProperty(labels, RESIDENCY_LABEL);
    const peer: ModelHostManifest = {
      ...arms.a.manifest,
      metadata: { ...arms.a.manifest.metadata, labels },
      spec: {
        ...arms.a.manifest.spec,
        hostedModels: [{ ...hostedA, rel: rawRel }],
      },
    };
    saveModelHost(peer, ctx.workloadsDir);

    const calls: string[] = [];
    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      catalogGroupOf: (rel) => {
        calls.push(rel);
        return undefined;
      },
    });
    recordPid(resultB);

    expect(resultB.ok).toBe(true);
    expect(residencyConflict(resultB)).toBeUndefined();
    expect(calls).toEqual([rawRel]);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}

test("K2: an escaping stored peer rel stays raw for catalog lookup", async () => {
  // Non-canonical on purpose: normalises to ../outside/<file>, so the escape
  // guard is what keeps the lookup raw.
  await expectRawOnlyPeerLookup((relA) => `sub/../../outside/${basename(relA)}`);
}, 60_000);

test("K4: a stored peer rel normalising to the models root stays raw for catalog lookup", async () => {
  await expectRawOnlyPeerLookup(() => "sub/..");
}, 60_000);

test("K5: a dot stored peer rel stays raw for catalog lookup", async () => {
  await expectRawOnlyPeerLookup(() => ".");
}, 60_000);

test("K3: a throwing lookup is no group for a dot-spelled candidate", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: dot(relB),
      catalogGroupOf: () => {
        throw new Error("catalog down");
      },
    });
    recordPid(resultB);

    expect(resultB.ok).toBe(true);
    expect(residencyConflict(resultB)).toBeUndefined();
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
