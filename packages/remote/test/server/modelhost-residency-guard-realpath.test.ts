// Part of #517
// DF-03 batch 146: catalog-backed residency membership must fall back to the
// realpath-relative spelling when both the lexical canonical and raw spellings
// miss. The hermetic harness is shared with
// modelhost-residency-guard-normalized-rel.test.ts: fake osmos-api sidecars,
// empty model files under a fresh mkdtemp root, and full cleanup in finally.

import { afterAll, afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { PidIdentityDeps } from "../../../core/src/pidIdentity.js";
import type { ModelHostManifest } from "../../src/workload/modelhost-schema.js";

import { reapFakeProcesses } from "../../../core/test/fake-process-reaper.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";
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

function directoryAlias(modelsDir: string, rel: string, alias: string): string {
  symlinkSync(dirname(join(modelsDir, rel)), join(modelsDir, alias));
  return `${alias}/${basename(rel)}`;
}

function fileAlias(modelsDir: string, rel: string, alias: string): string {
  symlinkSync(join(modelsDir, rel), join(modelsDir, alias));
  return alias;
}

function saveUnlabelledPeer(ctx: TestRoot, template: LoadedModelHostTemplate, rel: string): void {
  const hosted = template.manifest.spec.hostedModels[0];
  expect(hosted).toBeDefined();
  if (hosted === undefined) throw new Error("template A must declare a hosted model");
  const labels = { ...(template.manifest.metadata.labels ?? {}) };
  Reflect.deleteProperty(labels, RESIDENCY_LABEL);
  const peer: ModelHostManifest = {
    ...template.manifest,
    metadata: { ...template.manifest.metadata, labels },
    spec: {
      ...template.manifest.spec,
      hostedModels: [{ ...hosted, rel }],
    },
  };
  saveModelHost(peer, ctx.workloadsDir);
}

async function expectStoredPeerLookup(
  storedRel: string,
  arrange: (ctx: TestRoot) => void,
): Promise<void> {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    arrange(ctx);
    saveUnlabelledPeer(ctx, arms.a, storedRel);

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
    expect(calls).toEqual([storedRel]);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}

test("R1: candidate directory alias falls back to the realpath catalog group", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const aliasRel = directoryAlias(ctx.modelsDir, relB, "alias-dir");

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: aliasRel,
      catalogGroupOf: (rel) => (rel === relB ? GROUP : undefined),
    });
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("R2: candidate file alias falls back to the realpath catalog group", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const aliasRel = fileAlias(ctx.modelsDir, relB, "alias-b.gguf");

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: aliasRel,
      catalogGroupOf: (rel) => (rel === relB ? GROUP : undefined),
    });
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("R2b: a padded realpath catalog group is trimmed before matching", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const aliasRel = directoryAlias(ctx.modelsDir, relB, "alias-dir");

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: aliasRel,
      catalogGroupOf: (rel) => (rel === relB ? ` ${GROUP} ` : undefined),
    });
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("R2c: a blank realpath catalog group is no group", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relA = firstHostedRel(arms.a);
    const relB = firstHostedRel(arms.b);
    const aliasRelA = directoryAlias(ctx.modelsDir, relA, "alias-dir-a");
    const aliasRelB = directoryAlias(ctx.modelsDir, relB, "alias-dir-b");
    const blankForReal: CatalogGroupOf = (rel) =>
      rel === relA || rel === relB ? "   " : undefined;

    const resultA = await startHost(ctx, arms.a, ctx.portA, {
      residencyGroup: null,
      rel: aliasRelA,
      catalogGroupOf: blankForReal,
    });
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: aliasRelB,
      catalogGroupOf: blankForReal,
    });
    recordPid(resultB);

    expect(resultB.ok).toBe(true);
    expect(residencyConflict(resultB)).toBeUndefined();
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("R3: realpath fallback runs after canonical and raw lookups miss", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const aliasRel = directoryAlias(ctx.modelsDir, relB, "alias-dir");

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: `./${aliasRel}`,
      catalogGroupOf: (rel) => (rel === relB ? GROUP : undefined),
    });
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("R4: stored peer membership is reached through a symlinked rel", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relA = firstHostedRel(arms.a);
    const aliasRelA = directoryAlias(ctx.modelsDir, relA, "alias-dir-a");

    const resultA = await startHost(ctx, arms.a, ctx.portA, {
      residencyGroup: null,
      rel: aliasRelA,
      catalogGroupOf: () => undefined,
    });
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      catalogGroupOf: (rel) => (rel === relA ? GROUP : undefined),
    });
    recordPid(resultB);

    expectRunningRefusal(resultB, ctx.workloadsDir);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("R5: lookup order is canonical, raw, then realpath", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const aliasRel = directoryAlias(ctx.modelsDir, relB, "alias-dir");
    const spelled = `./${aliasRel}`;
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
    expect(calls).toEqual([aliasRel, spelled, relB]);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("G1: a lexical hit decides before the realpath fallback", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const aliasRel = directoryAlias(ctx.modelsDir, relB, "alias-dir");

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: aliasRel,
      catalogGroupOf: (rel) => {
        if (rel === aliasRel) return GROUP;
        if (rel === relB) return "other-group";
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

test("G2: a non-symlinked rel gets no extra lookup", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const calls: string[] = [];

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      catalogGroupOf: (rel) => {
        calls.push(rel);
        return undefined;
      },
    });
    recordPid(resultB);

    expect(resultB.ok).toBe(true);
    expect(calls).toEqual([relB]);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("G3: a symlink escaping the models root gets no realpath lookup", async () => {
  await expectStoredPeerLookup("escape/f.gguf", (ctx) => {
    const outside = join(ctx.root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "f.gguf"), "");
    symlinkSync(outside, join(ctx.modelsDir, "escape"));
  });
}, 60_000);

test("G4: a symlink to the models root itself gets no empty realpath lookup", async () => {
  await expectStoredPeerLookup("self", (ctx) => {
    symlinkSync(ctx.modelsDir, join(ctx.modelsDir, "self"));
  });
}, 60_000);

test("G5: a dangling symlink gets no realpath lookup", async () => {
  await expectStoredPeerLookup("gone.gguf", (ctx) => {
    symlinkSync(join(ctx.modelsDir, "missing.gguf"), join(ctx.modelsDir, "gone.gguf"));
  });
}, 60_000);

test("G6: a throwing realpath-candidate lookup is no group", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const aliasRel = directoryAlias(ctx.modelsDir, relB, "alias-dir");

    const resultA = await startHost(ctx, arms.a, ctx.portA);
    expect(resultA.ok).toBe(true);
    recordPid(resultA);

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      residencyGroup: null,
      rel: aliasRel,
      catalogGroupOf: (rel) => {
        if (rel === relB) throw new Error("catalog down");
        return undefined;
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

test("G7: a label wins without any catalog lookup", async () => {
  const arms = armTemplates();
  const root = newRoot();
  try {
    const ctx = await setupRoot(root, arms);
    const relB = firstHostedRel(arms.b);
    const aliasRel = directoryAlias(ctx.modelsDir, relB, "alias-dir");
    const calls: string[] = [];

    const resultB = await startHost(ctx, arms.b, ctx.portB, {
      rel: aliasRel,
      catalogGroupOf: (rel) => {
        calls.push(rel);
        return "other-group";
      },
    });
    recordPid(resultB);

    expect(resultB.ok).toBe(true);
    expect(calls).toEqual([]);
  } finally {
    await stopBoth(root);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
