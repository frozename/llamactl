// Part of #284 (DF-11): residency profile readout group projection
import { catalog } from "@llamactl/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ProfileWorkloadSource } from "../../src/residency/coordinator.js";
import type { ModelHostManifest } from "../../src/workload/modelhost-schema.js";
import type { ModelRun } from "../../src/workload/schema.js";

import { buildProfileSwitchRequest } from "../../src/residency/coordinator.js";
import { buildResidencyProfiles } from "../../src/residency/profiles.js";
import { router } from "../../src/router.js";
import { existsSync, mkdtempSync, rmSync } from "../../src/safe-fs.js";
import { ModelHostManifestSchema } from "../../src/workload/modelhost-schema.js";
import { saveModelHost } from "../../src/workload/modelhost-store.js";
import { ModelRunSchema } from "../../src/workload/schema.js";
import { saveWorkload } from "../../src/workload/store.js";

const NODE = "gpu1";
const GROUP = "z13-large-gpu";
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const GROUP_LABEL = "llamactl.io/residency-group";
// A builtin catalog row in packages/core/src/catalog.ts declaring residencyGroup GROUP.
const CATALOG_GROUP_REL =
  "GLM-5.3-Flash-AJ-GGUF/AJ-IQ2_XXS/GLM-5.3-Flash-AJ-IQ2_XXS-00001-of-00002.gguf";

type ProfileWorkloadKind = "ModelRun" | "ModelHost";

type ProfileReadoutMember = {
  workload: string;
  kind: ProfileWorkloadKind;
  protected: boolean;
  disabled: boolean;
  group?: string;
};

type PinnedReadoutEntry = {
  workload: string;
  kind: ProfileWorkloadKind;
  group?: string;
};

type ResidencyProfilesReadout = {
  node: string;
  optedIn: boolean;
  profiles: {
    profile: string;
    workloads: ProfileReadoutMember[];
  }[];
  pinned: PinnedReadoutEntry[];
  duplicateIds: string[];
};

type BuildResidencyProfilesInput = {
  node: string;
  modelRuns: readonly ModelRun[];
  modelHosts: readonly ModelHostManifest[];
  catalogGroupOf?: (src: ProfileWorkloadSource) => string | undefined;
};

type BuildResidencyProfiles = (input: BuildResidencyProfilesInput) => ResidencyProfilesReadout;

const buildProfiles: BuildResidencyProfiles = buildResidencyProfiles;

interface ManifestOptions {
  node?: string;
  profiles?: string;
  label?: string;
  rel?: string;
}

function runManifest(name: string, options: ManifestOptions = {}): ModelRun {
  return ModelRunSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelRun",
    metadata: {
      name,
      ...(options.label === undefined ? {} : { labels: { [GROUP_LABEL]: options.label } }),
      ...(options.profiles === undefined
        ? {}
        : { annotations: { [PROFILES_ANNOTATION]: options.profiles } }),
    },
    spec: {
      node: options.node ?? NODE,
      enabled: true,
      target: { kind: "rel", value: "org/repo/run.gguf" },
    },
  });
}

function hostManifest(name: string, options: ManifestOptions = {}): ModelHostManifest {
  return ModelHostManifestSchema.parse({
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: {
      name,
      ...(options.label === undefined ? {} : { labels: { [GROUP_LABEL]: options.label } }),
      ...(options.profiles === undefined
        ? {}
        : { annotations: { [PROFILES_ANNOTATION]: options.profiles } }),
    },
    spec: {
      engine: "omlx",
      node: options.node ?? NODE,
      enabled: true,
      binary: "/x/engine",
      endpoint: { host: "127.0.0.1", port: 8100 },
      hostedModels: [{ rel: options.rel ?? "org/repo/m.gguf" }],
    },
  });
}

function membersOf(result: ResidencyProfilesReadout, profile: string): ProfileReadoutMember[] {
  return result.profiles.find((entry) => entry.profile === profile)?.workloads ?? [];
}

function memberGroup(
  result: ResidencyProfilesReadout,
  profile: string,
  workload: string,
): string | undefined {
  return membersOf(result, profile).find((entry) => entry.workload === workload)?.group;
}

function readoutGroupOf(
  result: ResidencyProfilesReadout,
  workload: string,
): { present: boolean; group: string | undefined } {
  const entry =
    result.profiles
      .flatMap((profile) => profile.workloads)
      .find((member) => member.workload === workload) ??
    result.pinned.find((pinned) => pinned.workload === workload);
  return { present: entry !== undefined, group: entry?.group };
}

describe("buildResidencyProfiles residency groups", () => {
  test("G1: profile members carry a trimmed label group while group-less members omit the key", () => {
    const result = buildProfiles({
      node: NODE,
      modelRuns: [
        runManifest("big", { profiles: "chat", label: GROUP }),
        runManifest("small", { profiles: "chat" }),
      ],
      modelHosts: [],
      catalogGroupOf: () => undefined,
    });

    const members = membersOf(result, "chat");
    expect(members).toEqual([
      {
        workload: "big",
        kind: "ModelRun",
        protected: false,
        disabled: false,
        group: GROUP,
      },
      { workload: "small", kind: "ModelRun", protected: false, disabled: false },
    ]);
    const small = members.find((entry) => entry.workload === "small");
    expect(small !== undefined && "group" in small).toBe(false);
  });

  test("G2: labels normalize, blank labels fall back to the catalog, and labels win", () => {
    const catalogGroupOf = (src: ProfileWorkloadSource): string | undefined => {
      const name = src.manifest.metadata.name;
      if (name === "blank-label") return GROUP;
      if (name === "label-wins") return "other";
      return undefined;
    };
    const result = buildProfiles({
      node: NODE,
      modelRuns: [
        runManifest("padded-label", { profiles: "chat", label: `  ${GROUP}  ` }),
        runManifest("blank-label", { profiles: "chat", label: "   " }),
        runManifest("label-wins", { profiles: "chat", label: GROUP }),
      ],
      modelHosts: [],
      catalogGroupOf,
    });

    expect(memberGroup(result, "chat", "padded-label")).toBe(GROUP);
    expect(memberGroup(result, "chat", "blank-label")).toBe(GROUP);
    expect(memberGroup(result, "chat", "label-wins")).toBe(GROUP);
  });

  test("G3: pinned entries carry catalog groups and resolver failure omits only that group", () => {
    const catalogGroupOf = (src: ProfileWorkloadSource): string | undefined => {
      if (src.kind === "ModelHost" && src.manifest.metadata.name === "mh-a") return GROUP;
      throw new Error("catalog unavailable");
    };
    let result: ResidencyProfilesReadout | undefined;
    expect(() => {
      result = buildProfiles({
        node: NODE,
        modelRuns: [],
        modelHosts: [hostManifest("mh-a"), hostManifest("mh-b")],
        catalogGroupOf,
      });
    }).not.toThrow();

    expect(result?.pinned).toEqual([
      { workload: "mh-a", kind: "ModelHost", group: GROUP },
      { workload: "mh-b", kind: "ModelHost" },
    ]);
    const mhB = result?.pinned.find((entry) => entry.workload === "mh-b");
    expect(mhB !== undefined && "group" in mhB).toBe(false);
  });

  test("G4: readout groups agree with planner request groups across label and fallback paths", () => {
    const catalogGroupOf = (src: ProfileWorkloadSource): string | undefined => {
      const name = src.manifest.metadata.name;
      if (name === "blank-label" || name === "pinned-host") return GROUP;
      if (name === "labelled") return "other";
      return undefined;
    };
    const modelRuns = [
      runManifest("labelled", { profiles: "chat", label: GROUP }),
      runManifest("padded-label", { profiles: "chat", label: ` ${GROUP} ` }),
      runManifest("blank-label", { profiles: "chat", label: "   " }),
      runManifest("unlabelled", { profiles: "chat" }),
    ];
    const modelHosts = [hostManifest("pinned-host")];
    const workloadNames = [...modelRuns, ...modelHosts].map((manifest) => manifest.metadata.name);
    const observed = new Map(workloadNames.map((name) => [name, "stopped" as const]));

    const readout = buildProfiles({
      node: NODE,
      modelRuns,
      modelHosts,
      catalogGroupOf,
    });
    const built = buildProfileSwitchRequest({
      node: NODE,
      to: "chat",
      nowMs: 0,
      budgetGiB: null,
      modelRuns,
      modelHosts,
      observed,
      memoryGiBOf: () => 1,
      catalogGroupOf,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    for (const name of workloadNames) {
      const plannerWorkload = built.request.workloads.find((workload) => workload.id === name);
      const readoutGroup = readoutGroupOf(readout, name);
      expect(readoutGroup.present).toBe(true);
      expect(readoutGroup.group).toBe(plannerWorkload?.group);
    }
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

describe("residencyProfiles group projection", () => {
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llamactl-residency-profile-groups-"));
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

  test("G5: the router projects a label group without opening the residency store", async () => {
    saveWorkload(
      runManifest("chat-a", { node: "local", profiles: "chat", label: GROUP }),
      workloadsDir,
    );
    const caller = router.createCaller({}) as unknown as {
      residencyProfiles: (input: { node: string }) => Promise<ResidencyProfilesReadout>;
    };

    const result = await caller.residencyProfiles({ node: "local" });
    const member = membersOf(result, "chat").find((entry) => entry.workload === "chat-a");
    expect(member).toEqual({
      workload: "chat-a",
      kind: "ModelRun",
      protected: false,
      disabled: false,
      group: GROUP,
    });
    expect(existsSync(storePath)).toBe(false);
  });

  test("G6: the router resolves an unlabelled ModelHost's group from the builtin catalog", async () => {
    expect(
      catalog.BUILTIN_CATALOG.find((entry) => entry.rel === CATALOG_GROUP_REL)?.residencyGroup,
    ).toBe(GROUP);
    saveModelHost(
      hostManifest("mh-catalog", { node: "local", rel: CATALOG_GROUP_REL }),
      workloadsDir,
    );
    const caller = router.createCaller({}) as unknown as {
      residencyProfiles: (input: { node: string }) => Promise<ResidencyProfilesReadout>;
    };

    const result = await caller.residencyProfiles({ node: "local" });
    expect(result.pinned).toEqual([{ workload: "mh-catalog", kind: "ModelHost", group: GROUP }]);
    expect(existsSync(storePath)).toBe(false);
  });
});
