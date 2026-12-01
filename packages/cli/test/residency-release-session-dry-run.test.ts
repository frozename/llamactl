// #284 (DF-11) RED: `residency release-session --dry-run` must route only
// the read-only residencyReleaseSessionPreview query and render exactly what
// would be released. The fake node client records every procedure touch.
import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type * as ResidencyModule from "../src/commands/residency.js";

import { EMPTY_GLOBALS, resetGlobals, setGlobals } from "../src/dispatcher.js";

type PreviewPayload = {
  ok: boolean;
  dryRun: true;
  sessionId: string;
  workload?: string;
  refs?: number;
  forced?: boolean;
  source?: string;
  reason?: string;
  detail?: string;
};

const PREVIEW_OK: PreviewPayload = {
  ok: true,
  dryRun: true,
  sessionId: "s1",
  workload: "w1",
  refs: 0,
  forced: false,
  source: "operator",
};

const WET_OK = {
  ok: true,
  sessionId: "s1",
  workload: "w1",
  refs: 0,
  forced: false,
  source: "operator",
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
    residencyReleaseSessionPreview: {
      query: invoke("residencyReleaseSessionPreview", "query"),
    },
    residencyReleaseSession: { mutate: invoke("residencyReleaseSession", "mutate") },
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
    "residencyReleaseSessionPreview.query": (): Promise<unknown> => Promise.resolve(payload),
    "residencyReleaseSession.mutate": (): Promise<unknown> => Promise.resolve(WET_OK),
  };
}

function dryRunArgs(extra: string[] = []): string[] {
  return ["release-session", "s1", "--dry-run", "--node", "gpu1", ...extra];
}

describe("residency release-session --dry-run", () => {
  test("D1: queries the preview once and renders the dry-run release", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(),
      previewHandler(PREVIEW_OK),
    );

    expect(code).toBe(0);
    expect(stdout).toBe(
      "Release preview: s1 (workload w1, 0 in-flight request(s))\n" +
        "Mode: dry-run (no session released, nothing stopped)\n",
    );
    expect(stderr).toBe("");
    expect(rec.nodes).toEqual(["gpu1"]);
    expect(rec.calls).toEqual(["residencyReleaseSessionPreview.query"]);
    expect(rec.inputs).toEqual([{ sessionId: "s1", force: false }]);
  });

  test("D2: --force is passed to the preview and renders the forced suffix", async () => {
    const payload: PreviewPayload = { ...PREVIEW_OK, refs: 2, forced: true };
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(["--force"]),
      previewHandler(payload),
    );

    expect(code).toBe(0);
    expect(stdout.split("\n")[0]).toBe(
      "Release preview: s1 (workload w1, 2 in-flight request(s), forced; their leases stay held)",
    );
    expect(stderr).toBe("");
    expect(rec.calls).toEqual(["residencyReleaseSessionPreview.query"]);
    expect(rec.inputs).toEqual([{ sessionId: "s1", force: true }]);
  });

  test("D3: a preview refusal exits 1 with the reason and detail on stderr", async () => {
    const payload: PreviewPayload = {
      ok: false,
      dryRun: true,
      reason: "SessionInFlight",
      sessionId: "s1",
      workload: "w1",
      refs: 1,
      detail: "D",
    };
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(),
      previewHandler(payload),
    );

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("residency release-session: SessionInFlight: D");
    expect(rec.calls).toEqual(["residencyReleaseSessionPreview.query"]);
    expect(rec.inputs).toEqual([{ sessionId: "s1", force: false }]);
  });

  test("D4: --json prints the preview payload exactly and follows its ok flag", async () => {
    const okRun = await runWithRecorder(dryRunArgs(["--json"]), previewHandler(PREVIEW_OK));

    expect(okRun.code).toBe(0);
    expect(okRun.stdout).toBe(`${JSON.stringify(PREVIEW_OK, null, 2)}\n`);
    expect(okRun.stderr).toBe("");
    expect(okRun.rec.calls).toEqual(["residencyReleaseSessionPreview.query"]);
    expect(okRun.rec.inputs).toEqual([{ sessionId: "s1", force: false }]);

    const refusal: PreviewPayload = {
      ok: false,
      dryRun: true,
      reason: "SessionInFlight",
      sessionId: "s1",
      workload: "w1",
      refs: 1,
      detail: "D",
    };
    const refusalRun = await runWithRecorder(dryRunArgs(["--json"]), previewHandler(refusal));

    expect(refusalRun.code).toBe(1);
    expect(refusalRun.stdout).toBe(`${JSON.stringify(refusal, null, 2)}\n`);
    expect(refusalRun.stderr).toBe("");
    expect(refusalRun.rec.calls).toEqual(["residencyReleaseSessionPreview.query"]);
    expect(refusalRun.rec.inputs).toEqual([{ sessionId: "s1", force: false }]);
  });

  test("D5: --dry-run wins over --yes and the mutation is never touched", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(["--yes"]),
      previewHandler(PREVIEW_OK),
    );

    expect(code).toBe(0);
    expect(stdout).toContain("Mode: dry-run (no session released, nothing stopped)\n");
    expect(stderr).toBe("");
    expect(rec.nodes).toEqual(["gpu1"]);
    expect(rec.calls).toEqual(["residencyReleaseSessionPreview.query"]);
    expect(rec.inputs).toEqual([{ sessionId: "s1", force: false }]);
  });

  test("D6: --dry-run --node all is refused before touching the client", async () => {
    const { code, stderr, rec } = await runWithRecorder(
      ["release-session", "s1", "--dry-run", "--node", "all"],
      {},
    );

    expect(code).toBe(1);
    expect(stderr).toContain(
      "residency release-session: --node all is not supported; name one node",
    );
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });

  test("D6 regression guard: a missing session id with --dry-run is refused before any call", async () => {
    const { code, rec } = await runWithRecorder(
      ["release-session", "--dry-run", "--node", "gpu1"],
      {},
    );

    expect(code).toBe(1);
    expect(rec.calls).toEqual([]);
  });

  test("D7: usage documents the release-session dry-run preview", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(["release-session", "--help"], {});

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(
      "release-session <sessionId> --yes [--force] [--node <name>] [--json] [--dry-run]",
    );
    expect(stdout).toContain("residencyReleaseSessionPreview");
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });

  test("D8 regression guard: the real path still refuses without --yes before touching the client", async () => {
    const { code, stderr, rec } = await runWithRecorder(
      ["release-session", "s1", "--node", "gpu1"],
      {},
    );

    expect(code).toBe(1);
    expect(stderr).toContain("refusing without --yes");
    expect(rec.calls).toEqual([]);
  });
});
