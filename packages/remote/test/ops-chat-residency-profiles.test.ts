// #284 (DF-11): `llamactl.residency.profiles` Ops Chat dispatch — RED tests
// pinning the read-only residencyProfiles projection as a read-tier tool. At
// the pinned base dispatch returns unknown_tool, so the behavioral cases fail
// by assertion.
import { setResidencyLeaseRegistry } from "@llamactl/core/residency/leases";
import { setSessionRefcountRegistry } from "@llamactl/core/residency/sessions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readOpsChatAudit } from "../src/ops-chat/audit.js";
import { KNOWN_OPS_CHAT_TOOLS, OPS_CHAT_TOOLS } from "../src/ops-chat/dispatch.js";
import { router } from "../src/router.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "../src/safe-fs.js";
import {
  type ModelHostManifest,
  ModelHostManifestSchema,
} from "../src/workload/modelhost-schema.js";
import { saveModelHost } from "../src/workload/modelhost-store.js";
import { type ModelRun, ModelRunSchema } from "../src/workload/schema.js";
import { loadWorkloadByName, saveWorkload } from "../src/workload/store.js";

const TOOL = "llamactl.residency.profiles";
const NODE = "local";
const PROFILES_ANNOTATION = "llamactl.io/residency-profiles";
const PROTECTED_ANNOTATION = "llamactl.io/residency-protected";

const originalEnv = { ...process.env };
let root = "";
let workloadsDir = "";
let storePath = "";
let auditPath = "";

interface RunManifestOptions {
  node?: string;
  enabled?: boolean;
  profiles?: string;
  protected?: boolean;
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
    },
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

function seedFixture(): void {
  saveWorkload(runManifest("chat-a", { profiles: "chat" }), workloadsDir);
  saveWorkload(runManifest("code-b", { profiles: "code,chat", protected: true }), workloadsDir);
  saveWorkload(runManifest("dis-c", { profiles: "code", enabled: false }), workloadsDir);
  saveModelHost(hostManifest("mh"), workloadsDir);
  saveWorkload(runManifest("off-1", { node: "other", profiles: "chat" }), workloadsDir);
}

beforeEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  root = mkdtempSync(join(tmpdir(), "llamactl-opschat-residency-profiles-"));
  workloadsDir = join(root, "workloads");
  storePath = join(root, "residency", "operations.sqlite");
  auditPath = join(root, "ops-chat", "audit.jsonl");
  mkdirSync(workloadsDir, { recursive: true });
  mkdirSync(join(root, "models"), { recursive: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv, {
    DEV_STORAGE: join(root, "dev"),
    LOCAL_AI_RUNTIME_DIR: join(root, "runtime"),
    LOCAL_AI_PRESET_OVERRIDES_FILE: join(root, "preset-overrides.tsv"),
    LLAMACTL_WORKLOADS_DIR: workloadsDir,
    LLAMACTL_EMBERSYNTH_CONFIG: join(root, "embersynth.yaml"),
    LLAMACTL_CONFIG: join(root, "config"),
    LLAMACTL_RESIDENCY_STORE: storePath,
    LLAMA_CPP_MODELS: join(root, "models"),
    LLAMACTL_NODE_NAME: NODE,
    LLAMACTL_OPS_CHAT_AUDIT: auditPath,
  });
});

afterEach(() => {
  setResidencyLeaseRegistry(null);
  setSessionRefcountRegistry(null);
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
    root = "";
  }
});

describe("llamactl.residency.profiles Ops Chat dispatch", () => {
  test("OP1 registry: advertised as a read-tier tool on mcp + ops-chat", () => {
    expect((KNOWN_OPS_CHAT_TOOLS as readonly string[]).includes(TOOL)).toBe(true);
    const entry = OPS_CHAT_TOOLS.find((tool) => (tool.name as string) === TOOL);
    expect(entry).toBeDefined();
    expect(entry?.tier).toBe("read");
    expect(entry?.surfaces).toEqual(["mcp", "ops-chat"]);
  });

  test("OP2 parity: dispatch returns the residencyProfiles readout", async () => {
    seedFixture();
    const caller = router.createCaller({});
    const expected = await caller.residencyProfiles({ node: NODE });
    const res = await caller.operatorRunTool({
      name: TOOL,
      arguments: { node: NODE },
      dryRun: false,
    });

    expect(res.ok).toBe(true);
    expect(res.tier).toBe("read");
    expect(res.result).toEqual(expected);
    expect(expected.optedIn).toBe(true);
    expect(expected.profiles.map((profile) => profile.profile)).toEqual(["chat", "code"]);
  });

  test("OP3 never wet: mutation-shaped extras stay a readout and change nothing", async () => {
    seedFixture();
    const before = readdirSync(workloadsDir).sort();
    const caller = router.createCaller({});
    const expected = await caller.residencyProfiles({ node: NODE });
    const res = await caller.operatorRunTool({
      name: TOOL,
      arguments: { node: NODE, to: "chat", confirm: true, dryRun: false, from: "code" },
      dryRun: false,
    });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(expected);
    expect(existsSync(storePath)).toBe(false);
    expect(readdirSync(workloadsDir).sort()).toEqual(before);
    expect(loadWorkloadByName("dis-c", workloadsDir).spec.enabled).toBe(false);
  });

  test("OP4 missing node: surfaces the shared required-argument dispatch error", async () => {
    seedFixture();
    const caller = router.createCaller({});
    const res = await caller.operatorRunTool({
      name: TOOL,
      arguments: {},
      dryRun: false,
    });

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("dispatch_error");
    expect(res.error?.message).toContain("missing required argument: node");
  });

  test("OP5 audit: the operatorRunTool call appends one audit entry", async () => {
    seedFixture();
    const caller = router.createCaller({});
    await caller.operatorRunTool({
      name: TOOL,
      arguments: { node: NODE },
      dryRun: false,
    });

    const { entries } = readOpsChatAudit({ path: auditPath });
    const matching = entries.filter((entry) => entry.tool === TOOL);
    expect(matching).toHaveLength(1);
    expect(matching[0]?.ok).toBe(true);
    expect(matching[0]?.dryRun).toBe(false);
  });

  test("OP6 node routing: dispatch queries args.node, not LLAMACTL_NODE_NAME", async () => {
    seedFixture();
    const caller = router.createCaller({});
    const expected = await caller.residencyProfiles({ node: "other" });
    const res = await caller.operatorRunTool({
      name: TOOL,
      arguments: { node: "other" },
      dryRun: false,
    });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual(expected);
    expect((res.result as { node: string }).node).toBe("other");
    const text = JSON.stringify(res.result);
    expect(text).toContain("off-1");
    for (const local of ["chat-a", "code-b", "dis-c", "mh"]) {
      expect(text).not.toContain(local);
    }
  });
});
