// Part of #284 (DF-11): Ops Chat llamactl.residency.status forwards includeGenerations to the owner-scoped residencyStatus
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readOpsChatAudit } from "../src/ops-chat/audit.js";
import { router } from "../src/router.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";

const NODE = "gpu1";
const FOREIGN_NODE = "gpu2";
const ROW = {
  workload: "worker",
  kind: "ModelHost" as const,
  specDigest: "a".repeat(64),
  generationId: "b".repeat(64),
};
const ROUTER_ENV_KEYS = [
  "LLAMACTL_WORKLOADS_DIR",
  "LOCAL_AI_RUNTIME_DIR",
  "LLAMACTL_CONFIG",
  "DEV_STORAGE",
  "LLAMACTL_RESIDENCY_STORE",
  "LLAMACTL_OPS_CHAT_AUDIT",
  "LLAMACTL_UNIFIED_PROXY",
  "LLAMACTL_NODE_NAME",
] as const;

let tmp = "";
let auditPath = "";
let savedEnv: Record<string, string | undefined> = {};

function ownerFixture(): {
  capture: ReturnType<typeof mock>;
  owned: ReturnType<typeof router.createCaller>;
} {
  const capture = mock(() => ({
    nativeGenerationsObservedAtMs: 100,
    nativeGenerations: [ROW],
  }));
  const owned = router.createCaller({
    managedLaunchAdmission: {
      run: () => Promise.resolve({ ran: false, detail: "read-only" }),
      ownsNode: (node) => node === NODE,
      ownerNodeId: NODE,
      readNativeGenerationStatus: capture,
    },
  });
  return { capture, owned };
}

type GenerationFields = {
  nativeGenerationsObservedAtMs?: number;
  nativeGenerations?: unknown;
  managed?: unknown;
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-opschat-generations-"));
  auditPath = join(tmp, "ops-chat.jsonl");
  savedEnv = {};
  for (const key of ROUTER_ENV_KEYS) savedEnv[key] = process.env[key];
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: join(tmp, "workloads"),
    LOCAL_AI_RUNTIME_DIR: join(tmp, "runtime"),
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    DEV_STORAGE: join(tmp, "dev"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "operations.sqlite"),
    LLAMACTL_OPS_CHAT_AUDIT: auditPath,
    LLAMACTL_UNIFIED_PROXY: "0",
  });
  Reflect.deleteProperty(process.env, "LLAMACTL_NODE_NAME");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const key of ROUTER_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  tmp = "";
  auditPath = "";
  savedEnv = {};
});

describe("ops-chat residency.status includeGenerations forwarding", () => {
  test("RED-1 forwards the literal opt-in and returns owner generation evidence", async () => {
    const { capture, owned } = ownerFixture();

    const res = await owned.operatorRunTool({
      name: "llamactl.residency.status",
      arguments: { node: NODE, includeGenerations: true },
    });

    expect(res.ok).toBe(true);
    expect(res.tier).toBe("read");
    expect(res.result).toMatchObject({
      nativeGenerationsObservedAtMs: 100,
      nativeGenerations: [ROW],
    });
    expect(capture).toHaveBeenCalledTimes(1);
  });

  test("RED-2 matches the owner-scoped procedure generation fields", async () => {
    const { owned } = ownerFixture();

    const direct = await owned.residencyStatus({ node: NODE, includeGenerations: true });
    const res = await owned.operatorRunTool({
      name: "llamactl.residency.status",
      arguments: { node: NODE, includeGenerations: true },
    });

    expect(res.ok).toBe(true);
    const result = res.result as GenerationFields;
    expect(result.nativeGenerationsObservedAtMs).toEqual(direct.nativeGenerationsObservedAtMs);
    expect(result.nativeGenerations).toEqual(direct.nativeGenerations);
    expect(direct.managed).toBeUndefined();
    expect(result.managed).toEqual(direct.managed);
  });

  test("GUARD-3 only a literal boolean true opts in", async () => {
    const { capture, owned } = ownerFixture();
    const cases: Record<string, unknown>[] = [
      { node: NODE },
      { node: NODE, includeGenerations: false },
      { node: NODE, includeGenerations: "true" },
    ];

    for (const args of cases) {
      const res = await owned.operatorRunTool({
        name: "llamactl.residency.status",
        arguments: args,
      });
      expect(res.ok).toBe(true);
      expect(res.result).not.toHaveProperty("nativeGenerations");
    }
    expect(capture).not.toHaveBeenCalled();
  });

  test("GUARD-4 never reads native generations for a node the owner does not own", async () => {
    const { capture, owned } = ownerFixture();

    const res = await owned.operatorRunTool({
      name: "llamactl.residency.status",
      arguments: { node: FOREIGN_NODE, includeGenerations: true },
    });

    expect(res.ok).toBe(true);
    expect(res.result).not.toHaveProperty("nativeGenerations");
    expect(capture).not.toHaveBeenCalled();
  });

  test("GUARD-5 the opted-in read appends exactly one successful audit row", async () => {
    const { owned } = ownerFixture();

    const res = await owned.operatorRunTool({
      name: "llamactl.residency.status",
      arguments: { node: NODE, includeGenerations: true },
    });

    expect(res.ok).toBe(true);
    const { entries } = readOpsChatAudit({ path: auditPath });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tool: "llamactl.residency.status",
      ok: true,
      dryRun: false,
    });
  });

  test("GUARD-6 missing node remains a dispatch error", async () => {
    const { capture, owned } = ownerFixture();

    const res = await owned.operatorRunTool({
      name: "llamactl.residency.status",
      arguments: { includeGenerations: true },
    });

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("dispatch_error");
    expect(res.error?.message).toContain("missing required argument: node");
    expect(capture).not.toHaveBeenCalled();
  });
});
