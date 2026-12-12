// Part of #557

import { describe, expect, test } from "bun:test";

import { ModelHostManifestSchema } from "../../src/workload/modelhost-schema.js";

const BASE_ARGS = ["--max-context", "65536", "--parallel", "1"];

interface HostFixture {
  apiVersion: string;
  kind: string;
  metadata: { name: string };
  spec: Record<string, unknown> & { binary: string };
}

function libosmosHost(
  extraArgs: string[],
  resources?: Record<string, number>,
  engine = "libosmos",
): HostFixture {
  return {
    apiVersion: "llamactl/v1",
    kind: "ModelHost",
    metadata: { name: "osmos-budget" },
    spec: {
      engine,
      node: "local",
      binary: "/opt/osmos/bin/osmos-api",
      endpoint: { host: "127.0.0.1", port: 8092 },
      hostedModels: [{ rel: "DS/UD-IQ1_M/DS-UD-IQ1_M-00001-of-00005.gguf" }],
      extraArgs: [...BASE_ARGS, ...extraArgs],
      ...(resources ? { resources } : {}),
    },
  };
}

function issues(m: unknown): {
  result: ReturnType<typeof ModelHostManifestSchema.safeParse>;
  messages: string[];
} {
  const result = ModelHostManifestSchema.safeParse(m);
  return {
    result,
    messages: result.success ? [] : result.error.issues.map((issue) => issue.message),
  };
}

function expectBudgetRefusal(manifest: unknown, fragments: readonly string[]): void {
  const { result } = issues(manifest);
  expect(result.success).toBe(false);
  if (result.success) return;
  const matches = result.error.issues.filter(
    (issue) => issue.path.length === 2 && issue.path[0] === "spec" && issue.path[1] === "extraArgs",
  );
  expect(matches).toHaveLength(1);
  for (const fragment of fragments) {
    expect(matches[0]?.message).toContain(fragment);
  }
}

function expectAccepted(manifest: unknown): void {
  const parsed = issues(manifest);
  expect(parsed.messages).toEqual([]);
  expect(parsed.result.success).toBe(true);
}

describe("ModelHost libosmos --budget admission charge", () => {
  test("B1: refuses a separate-token budget above residentGiB", () => {
    expectBudgetRefusal(libosmosHost(["--budget", "120"], { residentGiB: 100 }), [
      "--budget",
      "120",
      "100",
    ]);
  });

  test("B2: refuses an inline fractional budget above expectedMemoryGiB", () => {
    expectBudgetRefusal(libosmosHost(["--budget=120.5"], { expectedMemoryGiB: 100 }), [
      "--budget",
      "120.5",
      "100",
    ]);
  });

  test("B3: refuses a fractional overshoot of the larger memory charge", () => {
    expectBudgetRefusal(
      libosmosHost(["--budget", "112.5"], { residentGiB: 100, expectedMemoryGiB: 112 }),
      ["--budget", "112.5", "112"],
    );
  });

  test("B4: refuses a drafted budget above the resident charge with dspark", () => {
    expectBudgetRefusal(
      libosmosHost(["--dspark", "d/dir", "--budget", "130"], {
        residentGiB: 112,
        diskBackedGiB: 115,
      }),
      ["--budget", "130", "112"],
    );
  });

  test("G1: accepts a budget equal to the resident charge", () => {
    expectAccepted(libosmosHost(["--budget", "100"], { residentGiB: 100 }));
  });

  test("G2: accepts a budget below the larger of residentGiB and expectedMemoryGiB", () => {
    expectAccepted(libosmosHost(["--budget", "120"], { residentGiB: 90, expectedMemoryGiB: 130 }));
  });

  test("G3: accepts budget auto", () => {
    expectAccepted(libosmosHost(["--budget", "auto"], { residentGiB: 1 }));
  });

  test("G4: accepts a budget when no resources are declared", () => {
    expectAccepted(libosmosHost(["--budget", "500"]));
  });

  test("G5: accepts malformed budget values for adapter validation", () => {
    for (const extraArgs of [
      ["--budget", "0x80"],
      ["--budget", "--no-guess"],
    ]) {
      expectAccepted(libosmosHost(extraArgs, { residentGiB: 1 }));
    }
  });

  test("G7: accepts an over-budget host while it is disabled, refuses it once enabled", () => {
    // Kills: dropping the !spec.enabled exemption in libosmosBudgetIssues
    const manifest = libosmosHost(["--budget", "120"], { residentGiB: 100 });
    expectAccepted({ ...manifest, spec: { ...manifest.spec, enabled: false } });
    expectBudgetRefusal({ ...manifest, spec: { ...manifest.spec, enabled: true } }, [
      "--budget",
      "120",
      "100",
    ]);
  });

  test("G6: accepts --budget on llamacpp because the rule is libosmos-only", () => {
    const manifest = libosmosHost(["--budget", "500"], { residentGiB: 1 }, "llamacpp");
    manifest.spec.binary = "/opt/llama/bin/llama-server";
    expectAccepted(manifest);
  });
});
