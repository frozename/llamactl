// #284 (DF-11): `llamactl residency profiles` — CLI projection of the read-only residencyProfiles query
import type { NodeClient } from "@llamactl/remote";

import { router, workloadSchema, workloadStore } from "@llamactl/remote";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as workloadMod from "../src/commands/workload.js";
import { extractGlobalFlags, resetGlobals, setGlobals } from "../src/dispatcher.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "../src/safe-fs.js";

const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

const SPAWN_TIMEOUT_MS = 10_000;
// Each bin case cold-starts the CLI; the test limit must sit above the 10 s spawnSync limit.
const CLI_SPAWN_TEST_TIMEOUT_MS = 20_000;

type ProfileWorkloadKind = "ModelRun" | "ModelHost";

type ResidencyProfileMember = {
  workload: string;
  kind: ProfileWorkloadKind;
  protected: boolean;
  disabled: boolean;
};

type ResidencyProfilesView = {
  node: string;
  optedIn: boolean;
  profiles: {
    profile: string;
    workloads: ResidencyProfileMember[];
  }[];
  pinned: {
    workload: string;
    kind: ProfileWorkloadKind;
  }[];
  duplicateIds: string[];
};

type ResidencyDeps = {
  getNodeClientByName: (node: string) => NodeClient;
};

type ResidencyRunner = (args: string[], deps?: ResidencyDeps) => Promise<number>;

type ResidencyProfilesRenderer = (view: ResidencyProfilesView) => string;

interface RunManifestOptions {
  node?: string;
  enabled?: boolean;
  profiles?: string;
  protected?: boolean;
  gateway?: boolean;
}

let tmp = "";
let workloadsDir = "";
let storePath = "";
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-profiles-cli-"));
  workloadsDir = join(tmp, "workloads");
  storePath = join(tmp, "residency-state", "operations.sqlite");
  savedEnv = {};
  for (const key of ROUTER_ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMACTL_NODE_NAME: "local",
  });
  resetGlobals();
});

afterEach(() => {
  for (const key of ROUTER_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
  workloadMod.__resetWorkloadTestSeams();
  resetGlobals();
  rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

async function loadResidency(): Promise<{ run: ResidencyRunner; mod: Record<string, unknown> }> {
  const mod = (await import("../src/commands/residency.js").catch(() => ({}))) as Record<
    string,
    unknown
  >;
  expect(typeof mod["runResidency"]).toBe("function");
  return { run: mod["runResidency"] as ResidencyRunner, mod };
}

function renderResidencyProfilesOf(mod: Record<string, unknown>): ResidencyProfilesRenderer {
  const fn = mod["renderResidencyProfiles"];
  expect(typeof fn).toBe("function");
  return fn as ResidencyProfilesRenderer;
}

function annotationsFor(options: RunManifestOptions): Record<string, string> | undefined {
  const annotations: Record<string, string> = {};
  if (options.profiles !== undefined) {
    annotations["llamactl.io/residency-profiles"] = options.profiles;
  }
  if (options.protected === true) {
    annotations["llamactl.io/residency-protected"] = "true";
  }
  return Object.keys(annotations).length === 0 ? undefined : annotations;
}

function runManifest(name: string, options: RunManifestOptions = {}): workloadSchema.ModelRun {
  const annotations = annotationsFor(options);
  return workloadSchema.ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...(annotations === undefined ? {} : { annotations }),
    },
    spec: {
      node: options.node ?? "local",
      enabled: options.enabled ?? true,
      target: { kind: "rel", value: "org/repo/run.gguf" },
      ...(options.gateway === true ? { gateway: true } : {}),
    },
  });
}

function seedProfilesRouterFixture(): void {
  workloadStore.saveWorkload(
    runManifest("chat-a", { node: "local", profiles: "chat" }),
    workloadsDir,
  );
  workloadStore.saveWorkload(
    runManifest("code-b", { node: "local", profiles: "code,chat", enabled: false }),
    workloadsDir,
  );
  workloadStore.saveWorkload(runManifest("embed", { node: "local" }), workloadsDir);
  workloadStore.saveWorkload(runManifest("off", { node: "other", profiles: "chat" }), workloadsDir);
  workloadStore.saveWorkload(
    runManifest("gw", { node: "local", profiles: "chat", gateway: true }),
    workloadsDir,
  );
}

function snapshotTree(dir: string, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [key, value] of snapshotTree(path, rel)) out.set(key, value);
    } else if (entry.isFile()) {
      out.set(rel, readFileSync(path).toString("base64"));
    }
  }
  return out;
}

function withCapturedIo<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const stdoutOrig = process.stdout.write.bind(process.stdout);
  const stderrOrig = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };

  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  return fn()
    .then((result) => ({ result, stdout, stderr }))
    .finally(() => {
      process.stdout.write = stdoutOrig;
      process.stderr.write = stderrOrig;
    });
}

function leafHandler(
  calls: string[],
  inputs: unknown[],
  handlers: Record<string, (input: unknown) => Promise<unknown>>,
  proc: string,
  method: string,
): (input: unknown) => Promise<unknown> {
  return async (input: unknown): Promise<unknown> => {
    calls.push(`${proc}.${method}`);
    inputs.push(input);
    const handler = handlers[`${proc}.${method}`];
    if (handler === undefined) {
      throw new Error(`unexpected ${proc}.${method}`);
    }
    return await handler(input);
  };
}

function procedureNamespace(
  calls: string[],
  inputs: unknown[],
  handlers: Record<string, (input: unknown) => Promise<unknown>>,
  proc: string,
): Record<string, unknown> {
  const target: Record<string, unknown> = {};
  return new Proxy(target, {
    get(_target, prop): unknown {
      if (typeof prop !== "string") return undefined;
      return leafHandler(calls, inputs, handlers, proc, prop);
    },
  });
}

function recordingClient(
  calls: string[],
  inputs: unknown[],
  handlers: Record<string, (input: unknown) => Promise<unknown>>,
): NodeClient {
  const target: Record<string, unknown> = {};
  return new Proxy(target, {
    get(_target, prop): unknown {
      if (typeof prop !== "string") return undefined;
      return procedureNamespace(calls, inputs, handlers, prop);
    },
  }) as unknown as NodeClient;
}

interface ResidencyRecording {
  calls: string[];
  inputs: unknown[];
  nodes: string[];
  deps: ResidencyDeps;
}

function setupResidency(
  handlers: Record<string, (input: unknown) => Promise<unknown>>,
): ResidencyRecording {
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const nodes: string[] = [];
  const client = recordingClient(calls, inputs, handlers);
  return {
    calls,
    inputs,
    nodes,
    deps: {
      getNodeClientByName: (node: string): NodeClient => {
        nodes.push(node);
        return client;
      },
    },
  };
}

function routerBackedDeps(): ResidencyDeps {
  return {
    getNodeClientByName: () =>
      ({
        residencyProfiles: {
          query: (input: { node: string }): Promise<unknown> =>
            router.createCaller({}).residencyProfiles(input),
        },
      }) as unknown as NodeClient,
  };
}

const CANNED: ResidencyProfilesView = {
  node: "gpu1",
  optedIn: true,
  profiles: [
    {
      profile: "chat",
      workloads: [
        { workload: "chat-a", kind: "ModelRun", protected: false, disabled: false },
        { workload: "embed", kind: "ModelHost", protected: true, disabled: false },
      ],
    },
    {
      profile: "code",
      workloads: [{ workload: "code-b", kind: "ModelRun", protected: false, disabled: true }],
    },
  ],
  pinned: [{ workload: "gw", kind: "ModelRun" }],
  duplicateIds: [],
};

async function expectProfilesRefusal(
  run: ResidencyRunner,
  rec: ResidencyRecording,
  args: string[],
  needle: string,
): Promise<void> {
  const { result: code, stdout, stderr } = await withCapturedIo(() => run(args, rec.deps));
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain(needle);
  expect(rec.calls).toEqual([]);
  expect(rec.nodes).toEqual([]);
}

describe("llamactl residency profiles", () => {
  test("profiles --json prints the residencyProfiles payload through the dispatcher", async () => {
    // Kills: dropping the profiles branch, or printing human output under --json.
    const { run } = await loadResidency();
    const rec = setupResidency({
      "residencyProfiles.query": (): Promise<unknown> => Promise.resolve(CANNED),
    });

    const {
      result: code,
      stdout,
      stderr,
    } = await withCapturedIo(() => run(["profiles", "--node", "gpu1", "--json"], rec.deps));

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual(CANNED);
    expect(rec.calls).toEqual(["residencyProfiles.query"]);
    expect(rec.inputs).toEqual([{ node: "gpu1" }]);
    expect(rec.nodes).toEqual(["gpu1"]);
  });

  test("profiles renders the human-readable profile listing", async () => {
    // Kills: dropping member flags, swapping profile and pinned sections, or warning on clean input.
    const { run, mod } = await loadResidency();
    const rec = setupResidency({
      "residencyProfiles.query": (): Promise<unknown> => Promise.resolve(CANNED),
    });

    const {
      result: code,
      stdout,
      stderr,
    } = await withCapturedIo(() => run(["profiles", "--node", "gpu1"], rec.deps));

    expect(code).toBe(0);
    expect(stderr).toBe("");
    const render = renderResidencyProfilesOf(mod);
    expect(stdout).toBe(render(CANNED));
    expect(stdout).toMatch(/^Node:\s+gpu1$/m);
    expect(stdout).toMatch(/^Opted in:\s+yes$/m);
    expect(stdout).toMatch(
      /^Profile chat:\s+chat-a \[ModelRun\], embed \[ModelHost, protected\]$/m,
    );
    expect(stdout).toMatch(/^Profile code:\s+code-b \[ModelRun, disabled\]$/m);
    expect(stdout).toMatch(/^Pinned:\s+gw \[ModelRun\]$/m);
    expect(stdout).not.toMatch(/^Warning:/m);
  });

  test("renderResidencyProfiles renders the empty opted-out view with a declaration hint", async () => {
    // Kills: omitting the empty-state hint that tells operators no --to target is declared.
    const { mod } = await loadResidency();
    const render = renderResidencyProfilesOf(mod);
    const rendered = render({
      node: "n1",
      optedIn: false,
      profiles: [],
      pinned: [],
      duplicateIds: [],
    });

    expect(rendered).toMatch(/^Opted in:\s+no$/m);
    expect(rendered).toMatch(/^Profiles:\s+\(none\)$/m);
    expect(rendered).toMatch(/^Pinned:\s+\(none\)$/m);
    expect(
      rendered.split("\n").some((line) => line.includes("llamactl.io/residency-profiles")),
    ).toBe(true);
  });

  test("renderResidencyProfiles warns about duplicate workload names", async () => {
    // Kills: dropping duplicateIds from the human operator surface.
    const { mod } = await loadResidency();
    const render = renderResidencyProfilesOf(mod);
    const rendered = render({ ...CANNED, duplicateIds: ["dup-a", "dup-b"] });

    expect(rendered).toMatch(/^Warning:\s+duplicate workload names on node: dup-a, dup-b$/m);
  });

  test("profiles --json matches the router-backed manifest readout end to end", async () => {
    // Kills: bypassing the router projection, including off-node or gateway manifests.
    seedProfilesRouterFixture();
    const { run } = await loadResidency();
    const expected = await router.createCaller({}).residencyProfiles({ node: "local" });
    expect(expected).toEqual({
      node: "local",
      optedIn: true,
      profiles: [
        {
          profile: "chat",
          workloads: [
            { workload: "chat-a", kind: "ModelRun", protected: false, disabled: false },
            { workload: "code-b", kind: "ModelRun", protected: false, disabled: true },
          ],
        },
        {
          profile: "code",
          workloads: [{ workload: "code-b", kind: "ModelRun", protected: false, disabled: true }],
        },
      ],
      pinned: [{ workload: "embed", kind: "ModelRun" }],
      duplicateIds: [],
    });

    const {
      result: code,
      stdout,
      stderr,
    } = await withCapturedIo(() =>
      run(["profiles", "--node", "local", "--json"], routerBackedDeps()),
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual(expected);
  });

  test("profiles is read-only: workloads tree and residency store untouched", async () => {
    // Kills: the profiles path writing manifests or opening the operation store.
    seedProfilesRouterFixture();
    const { run } = await loadResidency();
    const before = snapshotTree(workloadsDir);

    const json = await withCapturedIo(() =>
      run(["profiles", "--node", "local", "--json"], routerBackedDeps()),
    );
    expect(json.result).toBe(0);
    expect(json.stderr).toBe("");
    const human = await withCapturedIo(() =>
      run(["profiles", "--node", "local"], routerBackedDeps()),
    );
    expect(human.result).toBe(0);
    expect(human.stderr).toBe("");

    const after = snapshotTree(workloadsDir);
    expect([...after.entries()].sort()).toEqual([...before.entries()].sort());
    expect(existsSync(storePath)).toBe(false);
  });

  test("profiles --node=gpu1 equals syntax is accepted", async () => {
    // Kills: accepting only the split --node form.
    const { run } = await loadResidency();
    const rec = setupResidency({
      "residencyProfiles.query": (): Promise<unknown> => Promise.resolve(CANNED),
    });

    const { result: code, stderr } = await withCapturedIo(() =>
      run(["profiles", "--node=gpu1"], rec.deps),
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(rec.inputs).toEqual([{ node: "gpu1" }]);
    expect(rec.nodes).toEqual(["gpu1"]);
  });

  test("profiles takes the node from the global llamactl --node <n> residency profiles form", async () => {
    // Kills: dropping the getGlobals().nodeName fallback.
    const { run } = await loadResidency();
    const rec = setupResidency({
      "residencyProfiles.query": (): Promise<unknown> => Promise.resolve(CANNED),
    });
    const { globals, rest } = extractGlobalFlags(["--node", "gpu2", "residency", "profiles"]);
    expect(rest).toEqual(["residency", "profiles"]);
    setGlobals(globals);

    const globalOnly = await withCapturedIo(() => run(rest.slice(1), rec.deps));
    expect(globalOnly.result).toBe(0);
    expect(globalOnly.stderr).toBe("");
    expect(rec.nodes).toEqual(["gpu2"]);
    expect(rec.inputs).toEqual([{ node: "gpu2" }]);

    rec.calls.length = 0;
    rec.inputs.length = 0;
    rec.nodes.length = 0;

    const localFlag = await withCapturedIo(() =>
      run(["profiles", "--node", "gpu3", "--json"], rec.deps),
    );
    expect(localFlag.result).toBe(0);
    expect(rec.nodes).toEqual(["gpu3"]);
    expect(rec.inputs).toEqual([{ node: "gpu3" }]);
  });

  test("profiles exits 1 with the deadline message when the node does not answer", async () => {
    // Kills: dropping withNodeQueryDeadline so a hung node blocks the CLI forever.
    const { run } = await loadResidency();
    workloadMod.__setWorkloadTestSeams({ nodeQueryTimeoutMs: 25 });
    const rec = setupResidency({
      "residencyProfiles.query": (): Promise<unknown> => new Promise<unknown>(() => undefined),
    });

    const {
      result: code,
      stdout,
      stderr,
    } = await withCapturedIo(() => run(["profiles", "--node", "gpu1"], rec.deps));

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency profiles: node 'gpu1' did not answer within 25 ms");
  });

  test("profiles surfaces a rejecting query as exit 1", async () => {
    // Kills: swallowing a transport error into an exit-0 profile listing.
    const { run } = await loadResidency();
    const rec = setupResidency({
      "residencyProfiles.query": (): Promise<unknown> => Promise.reject(new Error("boom")),
    });

    const {
      result: code,
      stdout,
      stderr,
    } = await withCapturedIo(() => run(["profiles", "--node", "gpu1"], rec.deps));

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency profiles: boom");
  });

  test("residency --help advertises the profiles subcommand", async () => {
    // Kills: an unregistered usage or help line for profiles.
    const { run } = await loadResidency();
    const rec = setupResidency({});

    const { result: code, stdout, stderr } = await withCapturedIo(() => run(["--help"], rec.deps));

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(
      "  profiles --node <name> [--json] [--managed]   Read-only listing of declared residency profiles",
    );
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });

  describe("profiles refusals", () => {
    test("refuses --node all", async () => {
      // Kills: fanning a manifest readout out over every node in the context.
      const { run } = await loadResidency();
      const rec = setupResidency({});
      await expectProfilesRefusal(
        run,
        rec,
        ["profiles", "--node", "all"],
        "residency profiles: --node all is not supported",
      );
    });

    test("rejects unknown arguments", async () => {
      // Kills: silently ignoring an unrecognized flag.
      const { run } = await loadResidency();
      const rec = setupResidency({});
      await expectProfilesRefusal(
        run,
        rec,
        ["profiles", "--node", "gpu1", "--bogus"],
        "residency profiles: unknown argument --bogus",
      );
    });

    test("requires a value after --node", async () => {
      // Kills: shifting the missing value into the node name or crashing on argv exhaustion.
      const { run } = await loadResidency();
      const rec = setupResidency({});
      await expectProfilesRefusal(
        run,
        rec,
        ["profiles", "--node"],
        "residency profiles: --node requires a value",
      );
    });

    test("bare profiles requires --node rather than reporting an unknown subcommand", async () => {
      // Kills: the pre-fix retarget of profiles to the unknown-subcommand error.
      const { run } = await loadResidency();
      const rec = setupResidency({});

      const {
        result: code,
        stdout,
        stderr,
      } = await withCapturedIo(() => run(["profiles"], rec.deps));

      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("residency profiles: --node <name> is required");
      expect(stderr).not.toContain("Unknown residency subcommand");
      expect(rec.calls).toEqual([]);
      expect(rec.nodes).toEqual([]);
    });
  });
});

describe("bin residency profiles routing", () => {
  const BIN = join(import.meta.dir, "../src/bin.ts");

  function runBin(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
      env: {
        ...process.env,
        HOME: tmp,
        DEV_STORAGE: tmp,
        LLAMACTL_RESIDENCY_STORE: join(tmp, "residency-store.sqlite"),
      },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  test(
    "llamactl --help lists the residency profiles command",
    () => {
      // Kills: an unregistered top-level help line for residency profiles.
      const r = runBin(["--help"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("llamactl residency profiles --node <name>");
    },
    CLI_SPAWN_TEST_TIMEOUT_MS,
  );
});
