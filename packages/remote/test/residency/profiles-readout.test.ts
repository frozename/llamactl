// Part of #284 (DF-11): read-only residency profile listing
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../../src/router.js";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "../../src/safe-fs.js";
import {
  type ModelHostManifest,
  ModelHostManifestSchema,
} from "../../src/workload/modelhost-schema.js";
import { saveModelHost } from "../../src/workload/modelhost-store.js";
import { type ModelRun, ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

const NODE = "gpu1";
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const PROTECTED_ANNOTATION = "llamactl.io/residency-protected";
const profilesModulePath = "../../src/residency/profiles.js";

type ProfileWorkloadKind = "ModelRun" | "ModelHost";

type ProfileReadoutMember = {
  workload: string;
  kind: ProfileWorkloadKind;
  protected: boolean;
  disabled: boolean;
};

type ResidencyProfilesReadout = {
  node: string;
  optedIn: boolean;
  profiles: {
    profile: string;
    workloads: ProfileReadoutMember[];
  }[];
  pinned: {
    workload: string;
    kind: ProfileWorkloadKind;
  }[];
  duplicateIds: string[];
};

type BuildResidencyProfilesInput = {
  node: string;
  modelRuns: readonly ModelRun[];
  modelHosts: readonly ModelHostManifest[];
};

type ProfilesModule = {
  buildResidencyProfiles: (input: BuildResidencyProfilesInput) => ResidencyProfilesReadout;
};

async function loadProfilesMod(): Promise<ProfilesModule> {
  const mod = (await import(profilesModulePath).catch(() => ({}))) as Record<string, unknown>;
  expect(typeof mod["buildResidencyProfiles"]).toBe("function");
  return {
    buildResidencyProfiles: mod[
      "buildResidencyProfiles"
    ] as ProfilesModule["buildResidencyProfiles"],
  };
}

type RunPhase = "Pending" | "Running" | "Failed" | "Stopped";

interface RunManifestOptions {
  node?: string;
  enabled?: boolean;
  profiles?: string;
  protected?: boolean;
  phase?: RunPhase;
  gateway?: boolean;
}

interface HostManifestOptions {
  node?: string;
  profiles?: string;
  protected?: boolean;
}

function annotationsFor(options: {
  profiles?: string;
  protected?: boolean;
}): { annotations: Record<string, string> } | Record<string, never> {
  const annotations: Record<string, string> = {};
  if (options.profiles !== undefined) annotations[PROFILES_ANNOTATION] = options.profiles;
  if (options.protected === true) annotations[PROTECTED_ANNOTATION] = "true";
  return Object.keys(annotations).length === 0 ? {} : { annotations };
}

function runManifest(name: string, options: RunManifestOptions = {}): ModelRun {
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...annotationsFor(options),
    },
    spec: {
      node: options.node ?? NODE,
      enabled: options.enabled ?? true,
      target: { kind: "rel", value: "org/repo/run.gguf" },
      ...(options.gateway === true ? { gateway: true } : {}),
    },
    ...(options.phase === undefined
      ? {}
      : {
          status: {
            phase: options.phase,
            lastTransitionTime: "2026-01-01T00:00:00.000Z",
          },
        }),
  });
}

function hostManifest(name: string, options: HostManifestOptions = {}): ModelHostManifest {
  return ModelHostManifestSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: {
      name,
      ...annotationsFor(options),
    },
    spec: {
      engine: "omlx",
      node: options.node ?? NODE,
      binary: "/x/engine",
      endpoint: { host: "127.0.0.1", port: 8100 },
      hostedModels: [{ rel: "org/repo/m.gguf" }],
    },
  });
}

function member(
  workload: string,
  kind: ProfileWorkloadKind,
  overrides: { protected?: boolean; disabled?: boolean } = {},
): ProfileReadoutMember {
  return {
    workload,
    kind,
    protected: overrides.protected ?? false,
    disabled: overrides.disabled ?? false,
  };
}

function readout(
  buildResidencyProfiles: ProfilesModule["buildResidencyProfiles"],
  input: BuildResidencyProfilesInput,
): ResidencyProfilesReadout {
  return buildResidencyProfiles(input);
}

describe("buildResidencyProfiles", () => {
  test("L1: groups annotated runs by normalized profile and pins unannotated hosts", async () => {
    const { buildResidencyProfiles } = await loadProfilesMod();
    const result = readout(buildResidencyProfiles, {
      node: NODE,
      modelRuns: [
        runManifest("chat-a", { profiles: "chat" }),
        runManifest("code-b", { profiles: " code , chat,chat" }),
      ],
      modelHosts: [hostManifest("mh")],
    });
    expect(result).toEqual({
      node: NODE,
      optedIn: true,
      profiles: [
        {
          profile: "chat",
          workloads: [member("chat-a", "ModelRun"), member("code-b", "ModelRun")],
        },
        {
          profile: "code",
          workloads: [member("code-b", "ModelRun")],
        },
      ],
      pinned: [{ workload: "mh", kind: "ModelHost" }],
      duplicateIds: [],
    });
  });

  test("L2: excludes off-node workloads and gateway ModelRuns everywhere", async () => {
    const { buildResidencyProfiles } = await loadProfilesMod();
    const result = readout(buildResidencyProfiles, {
      node: NODE,
      modelRuns: [
        runManifest("far-run", { node: "gpu2", profiles: "chat" }),
        runManifest("gateway-run", { profiles: "chat", gateway: true }),
      ],
      modelHosts: [
        hostManifest("far-host-annotated", { node: "gpu2", profiles: "chat" }),
        hostManifest("far-host-pinned", { node: "gpu2" }),
      ],
    });
    expect(result).toEqual({
      node: NODE,
      optedIn: false,
      profiles: [],
      pinned: [],
      duplicateIds: [],
    });
  });

  test("L3: with no annotations on the node, every on-node workload is pinned", async () => {
    const { buildResidencyProfiles } = await loadProfilesMod();
    const result = readout(buildResidencyProfiles, {
      node: NODE,
      modelRuns: [runManifest("chat-a")],
      modelHosts: [hostManifest("mh")],
    });
    expect(result).toEqual({
      node: NODE,
      optedIn: false,
      profiles: [],
      pinned: [
        { workload: "chat-a", kind: "ModelRun" },
        { workload: "mh", kind: "ModelHost" },
      ],
      duplicateIds: [],
    });
  });

  test("L4: protected and disabled annotations stay visible on profile members", async () => {
    const { buildResidencyProfiles } = await loadProfilesMod();
    const result = readout(buildResidencyProfiles, {
      node: NODE,
      modelRuns: [
        runManifest("chat-a", { profiles: "chat", protected: true }),
        runManifest("code-b", { profiles: "chat", enabled: false }),
      ],
      modelHosts: [],
    });
    expect(result).toEqual({
      node: NODE,
      optedIn: true,
      profiles: [
        {
          profile: "chat",
          workloads: [
            member("chat-a", "ModelRun", { protected: true }),
            member("code-b", "ModelRun", { disabled: true }),
          ],
        },
      ],
      pinned: [],
      duplicateIds: [],
    });
  });

  test("L5: a ModelRun and ModelHost sharing a name report duplicateIds", async () => {
    const { buildResidencyProfiles } = await loadProfilesMod();
    const result = readout(buildResidencyProfiles, {
      node: NODE,
      modelRuns: [runManifest("dup", { profiles: "chat" })],
      modelHosts: [hostManifest("dup", { profiles: "chat" })],
    });
    expect(result.duplicateIds).toEqual(["dup"]);
  });

  test("L7: profiles sort by name regardless of first-seen order", async () => {
    const { buildResidencyProfiles } = await loadProfilesMod();
    const result = readout(buildResidencyProfiles, {
      node: NODE,
      modelRuns: [
        runManifest("zeta-run", { profiles: "zeta" }),
        runManifest("alpha-run", { profiles: "alpha" }),
      ],
      modelHosts: [hostManifest("mid-host", { profiles: "mid" })],
    });
    expect(result.profiles.map((p) => p.profile)).toEqual(["alpha", "mid", "zeta"]);
    expect(result.profiles).toEqual([
      { profile: "alpha", workloads: [member("alpha-run", "ModelRun")] },
      { profile: "mid", workloads: [member("mid-host", "ModelHost")] },
      { profile: "zeta", workloads: [member("zeta-run", "ModelRun")] },
    ]);
  });
});

const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_NODE_NAME",
] as const;

let tmp = "";
let workloadsDir = "";
let storePath = "";

async function residencyProfiles(input: { node: string }): Promise<ResidencyProfilesReadout> {
  const procs = (router as unknown as { _def: { procedures: Record<string, unknown> } })._def
    .procedures;
  expect(Object.keys(procs)).toContain("residencyProfiles");
  const caller = router.createCaller({}) as unknown as {
    residencyProfiles: (i: { node: string }) => Promise<ResidencyProfilesReadout>;
  };
  return await caller.residencyProfiles(input);
}

function seedRouterFixture(): void {
  saveWorkload(
    runManifest("chat-a", {
      node: "local",
      profiles: "chat",
      phase: "Running",
    }),
    workloadsDir,
  );
  saveWorkload(
    runManifest("code-b", {
      node: "local",
      profiles: "code",
      phase: "Stopped",
    }),
    workloadsDir,
  );
  saveModelHost(hostManifest("mh", { node: "local" }), workloadsDir);
}

describe("residencyProfiles procedure", () => {
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-profiles-"));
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
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    for (const key of ROUTER_ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  });

  test("L6: reads manifests without opening the residency store or writing workloads", async () => {
    seedRouterFixture();
    const before = readdirSync(workloadsDir).sort();
    const result = await residencyProfiles({ node: "local" });
    expect(result).toEqual({
      node: "local",
      optedIn: true,
      profiles: [
        {
          profile: "chat",
          workloads: [member("chat-a", "ModelRun")],
        },
        {
          profile: "code",
          workloads: [member("code-b", "ModelRun")],
        },
      ],
      pinned: [{ workload: "mh", kind: "ModelHost" }],
      duplicateIds: [],
    });
    expect(existsSync(storePath)).toBe(false);
    expect(readdirSync(workloadsDir).sort()).toEqual(before);
  });
});
