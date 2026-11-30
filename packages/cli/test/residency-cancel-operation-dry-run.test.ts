// #284 (DF-11) RED: `residency cancel-operation --dry-run` must route only
// the read-only residencyCancelOperationPreview query and render exactly what
// would be cancelled. The fake node client records every procedure touch.
import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type * as ResidencyModule from "../src/commands/residency.js";

import { EMPTY_GLOBALS, resetGlobals, setGlobals } from "../src/dispatcher.js";

type PreviewPayload = {
  ok: boolean;
  dryRun: true;
  outcome: string;
  operationId: string;
  detail: string;
  recordedOutcome?: string | null;
};

const PREVIEW_OK: PreviewPayload = {
  ok: true,
  dryRun: true,
  outcome: "would-request-cancel",
  operationId: "op-1",
  detail: "X",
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
    residencyCancelOperationPreview: {
      query: invoke("residencyCancelOperationPreview", "query"),
    },
    residencyCancelOperation: { mutate: invoke("residencyCancelOperation", "mutate") },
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
    "residencyCancelOperationPreview.query": (): Promise<unknown> => Promise.resolve(payload),
  };
}

function dryRunArgs(extra: string[] = []): string[] {
  return ["cancel-operation", "op-1", "--dry-run", "--node", "n", ...extra];
}

describe("residency cancel-operation --dry-run", () => {
  test("D1: queries the preview once and renders the dry-run outcome", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(),
      previewHandler(PREVIEW_OK),
    );

    expect(code).toBe(0);
    expect(stdout).toBe(
      "Cancel preview: op-1 would-request-cancel: X\n" +
        "Mode: dry-run (no abort delivered, nothing stopped)\n",
    );
    expect(stderr).toBe("");
    expect(rec.nodes).toEqual(["n"]);
    expect(rec.calls).toEqual(["residencyCancelOperationPreview.query"]);
    expect(rec.inputs).toEqual([{ operationId: "op-1" }]);
  });

  test("D2: adding --yes to a dry run still never calls the mutation", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(["--yes"]),
      previewHandler(PREVIEW_OK),
    );

    expect(code).toBe(0);
    expect(stdout).toContain("Mode: dry-run (no abort delivered, nothing stopped)\n");
    expect(stderr).toBe("");
    expect(rec.nodes).toEqual(["n"]);
    expect(rec.calls).toEqual(["residencyCancelOperationPreview.query"]);
    expect(rec.inputs).toEqual([{ operationId: "op-1" }]);
  });

  test("D3: a preview refusal exits 1 with the outcome and detail on stderr", async () => {
    const payload: PreviewPayload = {
      ok: false,
      dryRun: true,
      outcome: "not-found",
      operationId: "op-1",
      detail: "D",
    };
    const { code, stdout, stderr, rec } = await runWithRecorder(
      dryRunArgs(),
      previewHandler(payload),
    );

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency cancel-operation: not-found: D\n");
    expect(rec.nodes).toEqual(["n"]);
    expect(rec.calls).toEqual(["residencyCancelOperationPreview.query"]);
    expect(rec.inputs).toEqual([{ operationId: "op-1" }]);
  });

  test("D4: --json prints the preview payload and follows its ok flag", async () => {
    const okRun = await runWithRecorder(dryRunArgs(["--json"]), previewHandler(PREVIEW_OK));

    expect(okRun.code).toBe(0);
    expect(okRun.stdout).toBe(`${JSON.stringify(PREVIEW_OK, null, 2)}\n`);
    expect(okRun.stderr).toBe("");
    expect(okRun.rec.calls).toEqual(["residencyCancelOperationPreview.query"]);
    expect(okRun.rec.inputs).toEqual([{ operationId: "op-1" }]);

    const refusal: PreviewPayload = {
      ok: false,
      dryRun: true,
      outcome: "not-found",
      operationId: "op-1",
      detail: "D",
    };
    const refusalRun = await runWithRecorder(dryRunArgs(["--json"]), previewHandler(refusal));

    expect(refusalRun.code).toBe(1);
    expect(refusalRun.stdout).toBe(`${JSON.stringify(refusal, null, 2)}\n`);
    expect(refusalRun.stderr).toBe("");
    expect(refusalRun.rec.calls).toEqual(["residencyCancelOperationPreview.query"]);
    expect(refusalRun.rec.inputs).toEqual([{ operationId: "op-1" }]);
  });

  test("D5: dry-run guards exit before touching the client", async () => {
    const missingId = await runWithRecorder(["cancel-operation", "--dry-run", "--node", "n"], {});

    expect(missingId.code).toBe(1);
    expect(missingId.stderr).toContain("an operation id is required");
    expect(missingId.rec.calls).toEqual([]);
    expect(missingId.rec.nodes).toEqual([]);

    const allNodes = await runWithRecorder(
      ["cancel-operation", "op-1", "--dry-run", "--node", "all"],
      {},
    );

    expect(allNodes.code).toBe(1);
    expect(allNodes.stderr).toContain("--node all is not supported");
    expect(allNodes.rec.calls).toEqual([]);
    expect(allNodes.rec.nodes).toEqual([]);
  });

  test("D6: usage documents --dry-run on cancel-operation", async () => {
    const { code, stdout, stderr, rec } = await runWithRecorder(["--help"], {});

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(
      "cancel-operation <operationId> --yes [--node <name>] [--json] [--dry-run]",
    );
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });

  test("G1: the wet command still refuses without --yes before touching the client", async () => {
    const { code, stderr, rec } = await runWithRecorder(
      ["cancel-operation", "op-1", "--node", "n"],
      {},
    );

    expect(code).toBe(1);
    expect(stderr).toContain("refusing without --yes");
    expect(rec.calls).toEqual([]);
    expect(rec.nodes).toEqual([]);
  });
});
