// #284 (DF-11): RED pins for managed apply-profile transport failure contracts.
import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type ResidencyDeps, runResidency } from "../src/commands/residency.js";
import { resetGlobals } from "../src/dispatcher.js";

const BASE = ["apply-profile", "--node", "local", "--to", "code", "--from", "chat", "--managed"];
const BASE_WITHOUT_FROM = ["apply-profile", "--node", "local", "--to", "code", "--managed"];

const notFound = Object.assign(
  new Error('No mutation procedure on path "residencyApplyManagedProfile"'),
  { data: { code: "NOT_FOUND", httpStatus: 404 } },
);
const dropped = new Error("socket hang up: connect ECONNRESET");

beforeEach(() => {
  resetGlobals();
});

afterEach(() => {
  resetGlobals();
});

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

function fakeDeps(
  err: Error,
): ResidencyDeps & { managedInputs: unknown[]; legacyInputs: unknown[] } {
  const managedInputs: unknown[] = [];
  const legacyInputs: unknown[] = [];
  return {
    managedInputs,
    legacyInputs,
    getNodeClientByName: () =>
      ({
        residencyApplyManagedProfile: {
          mutate: (input: unknown) => {
            managedInputs.push(input);
            return Promise.reject(err);
          },
        },
        residencyApplyProfile: {
          mutate: (input: unknown) => {
            legacyInputs.push(input);
            return Promise.reject(err);
          },
        },
      }) as unknown as NodeClient,
  };
}

async function runApplyProfile(
  argv: string[],
  err: Error,
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  managedInputs: unknown[];
  legacyInputs: unknown[];
}> {
  const deps = fakeDeps(err);
  const { result: code, stdout, stderr } = await withCapturedIo(() => runResidency(argv, deps));
  return {
    code,
    stdout,
    stderr,
    managedInputs: deps.managedInputs,
    legacyInputs: deps.legacyInputs,
  };
}

function parseStdoutJson(stdout: string): Record<string, unknown> | null {
  if (stdout.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function expectedManagedFailure({
  outcome,
  dryRun,
  from,
  refusal,
}: {
  outcome: string;
  dryRun: boolean;
  from: string | null;
  refusal: { reason: string; detail: string };
}): Record<string, unknown> {
  return {
    ok: false,
    outcome,
    dryRun,
    node: "local",
    to: "code",
    from,
    steps: [],
    deferred: [],
    refusal,
  };
}

const unavailableFailure = {
  reason: "ManagedProfileUnavailable",
  detail: "the agent does not support managed profile version 1",
};

describe("#284 apply-profile managed transport failures", () => {
  test("M1: JSON dry run reports an old agent without the managed procedure", async () => {
    const { code, stdout, stderr, managedInputs, legacyInputs } = await runApplyProfile(
      [...BASE, "--json"],
      notFound,
    );

    expect(code).toBe(1);
    expect(parseStdoutJson(stdout)).toEqual(
      expectedManagedFailure({
        outcome: "refused",
        dryRun: true,
        from: "chat",
        refusal: unavailableFailure,
      }),
    );
    expect(stderr).toBe("");
    expect(managedInputs).toEqual([
      { node: "local", to: "code", from: "chat", dryRun: true, version: 1 },
    ]);
    expect(legacyInputs).toEqual([]);
  });

  test("M2: JSON dry run refuses when the managed result is dropped", async () => {
    const { code, stdout, stderr, managedInputs, legacyInputs } = await runApplyProfile(
      [...BASE, "--json"],
      dropped,
    );

    expect(code).toBe(1);
    expect(parseStdoutJson(stdout)).toEqual(
      expectedManagedFailure({
        outcome: "refused",
        dryRun: true,
        from: "chat",
        refusal: {
          reason: "ProfileTransportError",
          detail: "the managed profile result could not be retrieved",
        },
      }),
    );
    expect(stderr).toBe("");
    expect(managedInputs).toEqual([
      { node: "local", to: "code", from: "chat", dryRun: true, version: 1 },
    ]);
    expect(legacyInputs).toEqual([]);
  });

  test("M3: JSON wet run reports an unknown outcome when the managed result is dropped", async () => {
    const { code, stdout, stderr, managedInputs, legacyInputs } = await runApplyProfile(
      [...BASE, "--execute", "--yes", "--json"],
      dropped,
    );

    expect(code).toBe(1);
    expect(parseStdoutJson(stdout)).toEqual(
      expectedManagedFailure({
        outcome: "unknown",
        dryRun: false,
        from: "chat",
        refusal: {
          reason: "ProfileOutcomeUnknown",
          detail: "the managed profile result could not be retrieved",
        },
      }),
    );
    expect(stderr).toBe("");
    expect(managedInputs).toEqual([
      { node: "local", to: "code", from: "chat", dryRun: false, confirm: true, version: 1 },
    ]);
    expect(legacyInputs).toEqual([]);
  });

  test("M4: text wet run keeps the transport detail while marking the outcome unknown", async () => {
    const { code, stdout, stderr, legacyInputs } = await runApplyProfile(
      [...BASE, "--execute", "--yes"],
      dropped,
    );

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(
      "residency apply-profile: ProfileOutcomeUnknown: the managed profile result could not be retrieved",
    );
    expect(stderr).toContain("ECONNRESET");
    expect(legacyInputs).toEqual([]);
  });

  test("M5: JSON output keeps an omitted source profile as explicit null", async () => {
    const { code, stdout, stderr, managedInputs, legacyInputs } = await runApplyProfile(
      [...BASE_WITHOUT_FROM, "--json"],
      notFound,
    );

    expect(code).toBe(1);
    expect(parseStdoutJson(stdout)).toEqual(
      expectedManagedFailure({
        outcome: "refused",
        dryRun: true,
        from: null,
        refusal: unavailableFailure,
      }),
    );
    expect(stderr).toBe("");
    expect(managedInputs).toEqual([{ node: "local", to: "code", dryRun: true, version: 1 }]);
    expect(legacyInputs).toEqual([]);
  });

  test("K1: text dry run keeps the old-agent refusal contract", async () => {
    const { code, stdout, stderr, legacyInputs } = await runApplyProfile(BASE, notFound);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(
      "ManagedProfileUnavailable: the agent does not support managed profile version 1",
    );
    expect(legacyInputs).toEqual([]);
  });

  test("K2: the legacy JSON error contract is unchanged", async () => {
    const legacyArgv = [
      "apply-profile",
      "--node",
      "local",
      "--to",
      "code",
      "--from",
      "chat",
      "--json",
    ];
    const { code, stdout, stderr, managedInputs } = await runApplyProfile(legacyArgv, dropped);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("residency apply-profile: socket hang up: connect ECONNRESET\n");
    expect(managedInputs).toEqual([]);
  });
});
