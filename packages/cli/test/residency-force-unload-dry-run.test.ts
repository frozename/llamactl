// #284 (DF-11) RED: `residency force-unload --dry-run` must route only the
// read-only residencyForceUnloadPreview query and render exactly what would be
// revoked or released. The fake node client records every procedure touch.
import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type * as ResidencyModule from "../src/commands/residency.js";

import { EMPTY_GLOBALS, resetGlobals, setGlobals } from "../src/dispatcher.js";

type PreviewPayload = {
  ok: boolean;
  dryRun: true;
  workload: string;
  kind?: string;
  currentEpoch?: number;
  wouldRevoke?: string[];
  wouldReleaseSessions?: string[];
  source?: string;
  reason?: string;
  detail?: string;
};

const PREVIEW_OK: PreviewPayload = {
  ok: true,
  dryRun: true,
  workload: "w1",
  kind: "modelrun",
  currentEpoch: 3,
  wouldRevoke: ["w1#1"],
  wouldReleaseSessions: ["s1", "s2"],
  source: "operator",
  reason: "drill",
};

beforeEach(() => {
  setGlobals({ ...EMPTY_GLOBALS });
});

afterEach(() => {
  resetGlobals();
});

async function loadResidency(): Promise<typeof ResidencyModule> {
  const mod = (await import("../src/commands/residency.js").catch(() => ({}))) as Record<
    string,
    unknown
  >;
  expect(typeof mod["runResidency"]).toBe("function");
  return mod as unknown as typeof ResidencyModule;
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

type Handler = (input: unknown) => Promise<unknown>;

type Recording = {
  calls: string[];
  inputs: unknown[];
  nodes: string[];
  deps: { getNodeClientByName: (node: string) => NodeClient };
};

function recorder(handlers: Record<string, Handler>): Recording {
  const calls: string[] = [];
  const inputs: unknown[] = [];
  const nodes: string[] = [];
  const invoke = (proc: string, method: string): Handler => {
    return async (input: unknown): Promise<unknown> => {
      const key = `${proc}.${method}`;
      calls.push(key);
      inputs.push(input);
      const handler = handlers[key];
      if (handler === undefined) {
        throw new Error(`unexpected ${key}`);
      }
      return await handler(input);
    };
  };
  const client = {
    residencyForceUnloadPreview: { query: invoke("residencyForceUnloadPreview", "query") },
    residencyForceUnload: { mutate: invoke("residencyForceUnload", "mutate") },
  } as unknown as NodeClient;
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

async function runWithRecorder(
  args: string[],
  handlers: Record<string, Handler>,
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  rec: Recording;
}> {
  const residency = await loadResidency();
  const rec = recorder(handlers);
  const captured = await withCapturedIo(() => residency.runResidency(args, rec.deps));
  return { code: captured.result, stdout: captured.stdout, stderr: captured.stderr, rec };
}

function previewHandler(payload: PreviewPayload): Record<string, Handler> {
  return {
    "residencyForceUnloadPreview.query": (): Promise<unknown> => Promise.resolve(payload),
  };
}

function dryRunArgs(extra: string[] = []): string[] {
  return ["force-unload", "w1", "--reason", "drill", "--dry-run", "--node", "gpu1", ...extra];
}

describe("residency force-unload --dry-run", () => {
  test("CD1: queries the preview once and renders the dry-run plan", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(),
      previewHandler(PREVIEW_OK),
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(rec.nodes).toEqual(["gpu1"]);
    expect(rec.calls).toEqual(["residencyForceUnloadPreview.query"]);
    expect(rec.inputs).toEqual([{ workload: "w1", reason: "drill" }]);
    expect(stdout).toContain(
      "Forced unload preview: w1 (kind modelrun, epoch 3, would revoke 1 lease(s), source operator, reason drill)\n",
    );
    expect(stdout).toContain("Would revoke: w1#1\n");
    expect(stdout).toContain("Would release: s1, s2\n");
    expect(stdout).toContain(
      "Mode: dry-run (no leases revoked, no sessions released, nothing stopped)\n",
    );
  });

  test("CD2: adding --yes to a dry run still never calls the mutation", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(["--yes"]),
      previewHandler(PREVIEW_OK),
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Mode: dry-run");
    expect(rec.nodes).toEqual(["gpu1"]);
    expect(rec.calls).toEqual(["residencyForceUnloadPreview.query"]);
    expect(rec.inputs).toEqual([{ workload: "w1", reason: "drill" }]);
  });

  test("CD3: --dry-run --json prints the preview payload", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(["--json"]),
      previewHandler(PREVIEW_OK),
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual(PREVIEW_OK);
    expect(rec.calls).toEqual(["residencyForceUnloadPreview.query"]);
  });

  test("CD4: a typed preview refusal exits 1 with the detail on stderr", async () => {
    const payload: PreviewPayload = {
      ok: false,
      dryRun: true,
      reason: "UnknownWorkload",
      workload: "ghost",
      detail: "x",
    };
    const { code, stdout, stderr, rec } = await runWithRecorder(
      ["force-unload", "ghost", "--reason", "drill", "--dry-run", "--node", "gpu1"],
      previewHandler(payload),
    );

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency force-unload: UnknownWorkload: x");
    expect(rec.calls).toEqual(["residencyForceUnloadPreview.query"]);
    expect(rec.inputs).toEqual([{ workload: "ghost", reason: "drill" }]);
  });

  test("CD4b: --dry-run --json with a typed refusal prints the payload and exits 1", async () => {
    const payload: PreviewPayload = {
      ok: false,
      dryRun: true,
      reason: "UnknownWorkload",
      workload: "ghost",
      detail: "x",
    };
    const { code, stdout, stderr, rec } = await runWithRecorder(
      ["force-unload", "ghost", "--reason", "drill", "--dry-run", "--node", "gpu1", "--json"],
      previewHandler(payload),
    );

    expect(code).toBe(1);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual(payload);
    expect(rec.nodes).toEqual(["gpu1"]);
    expect(rec.calls).toEqual(["residencyForceUnloadPreview.query"]);
    expect(rec.inputs).toEqual([{ workload: "ghost", reason: "drill" }]);
  });

  test("CD5: empty predictions render as none", async () => {
    const payload: PreviewPayload = {
      ...PREVIEW_OK,
      wouldRevoke: [],
      wouldReleaseSessions: [],
    };
    const { code, stdout, stderr } = await runWithRecorder(dryRunArgs(), previewHandler(payload));

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Would revoke: none\n");
    expect(stdout).toContain("Would release: none\n");
  });

  test("CD6: usage documents --dry-run on force-unload", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(["--help"], {});

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(
      "force-unload <workload> --reason <text> --yes [--node <name>] [--json] [--dry-run]",
    );
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });

  test("G1: --dry-run without --reason exits before touching the client", async () => {
    const { code, rec } = await runWithRecorder(
      ["force-unload", "w1", "--dry-run", "--node", "gpu1"],
      {},
    );

    expect(code).toBe(1);
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });

  test("G2: --dry-run --node all exits before touching the client", async () => {
    const { code, rec } = await runWithRecorder(
      ["force-unload", "w1", "--reason", "drill", "--dry-run", "--node", "all"],
      {},
    );

    expect(code).toBe(1);
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });

  test("G3: the real path still refuses without --yes before touching the client", async () => {
    const { code, stderr, rec } = await runWithRecorder(
      ["force-unload", "w1", "--reason", "drill", "--node", "gpu1"],
      {},
    );

    expect(code).toBe(1);
    expect(stderr).toContain("refusing without --yes");
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });
});
