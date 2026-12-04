// Part of #519
import type { NodeClient } from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  renderResidencyApplyProfile,
  type ResidencyDeps,
  runResidency,
} from "../src/commands/residency.js";
import { resetGlobals } from "../src/dispatcher.js";

const DRY_ARGV = ["apply-profile", "--node", "local", "--to", "code", "--from", "chat"];
const WET_ARGV = [...DRY_ARGV, "--execute", "--yes"];
const S1 =
  "NodeRun 'mac-a' sets spec.residency but metadata.name 'mac-a' differs from spec.node 'local': " +
  "the policy would apply to node 'mac-a', not 'local'";
const S2 =
  "NodeRun 'mac-b' sets spec.budget but metadata.name 'mac-b' differs from spec.node 'local': " +
  "the budget would apply to node 'mac-b', not 'local'";
const I1 =
  "NodeRun local: spec.budget.memoryGiB is set, so spec.residency.safetyMarginRatio is inert";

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

function fakeDeps(result: unknown): ResidencyDeps & { inputs: unknown[] } {
  const inputs: unknown[] = [];
  return {
    inputs,
    getNodeClientByName: () =>
      ({
        residencyApplyProfile: {
          mutate: (input: unknown) => {
            inputs.push(input);
            return Promise.resolve(result);
          },
        },
      }) as unknown as NodeClient,
  };
}

async function runApplyProfile(
  payload: Record<string, unknown>,
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string; inputs: unknown[] }> {
  const deps = fakeDeps(payload);
  const { result: code, stdout, stderr } = await withCapturedIo(() => runResidency(argv, deps));
  return { code, stdout, stderr, inputs: deps.inputs };
}

function dryRunPayload(
  warnings: { scope?: string[]; inert?: string[] } = {},
): Record<string, unknown> {
  return {
    ok: true,
    outcome: "dry-run",
    dryRun: true,
    node: "local",
    from: "chat",
    to: "code",
    steps: [{ action: "stop", workload: "a", status: "planned" }],
    deferred: [],
    ...(warnings.scope !== undefined ? { knobScopeWarnings: warnings.scope } : {}),
    ...(warnings.inert !== undefined ? { inertKnobWarnings: warnings.inert } : {}),
  };
}

function refusalPayload(
  warnings: { scope?: string[]; inert?: string[] } = {},
): Record<string, unknown> {
  return {
    ok: false,
    outcome: "refused",
    dryRun: true,
    node: "local",
    from: "chat",
    to: "code",
    steps: [],
    deferred: [],
    refusal: { reason: "Cooldown", detail: "switch cooldown active" },
    ...(warnings.scope !== undefined ? { knobScopeWarnings: warnings.scope } : {}),
    ...(warnings.inert !== undefined ? { inertKnobWarnings: warnings.inert } : {}),
  };
}

describe("#519 apply-profile knob-scope warning text", () => {
  test("K1: dry-run success prints knob-scope warnings after Outcome and before steps", async () => {
    const { code, stdout, stderr } = await runApplyProfile(
      dryRunPayload({ scope: [S1, S2] }),
      DRY_ARGV,
    );

    expect(code).toBe(0);
    const lines = stdout.split("\n");
    const outcomeIndex = lines.findIndex((line) => line.startsWith("Outcome:"));
    const stopIndex = lines.findIndex((line) => line.startsWith("  stop:"));
    expect(outcomeIndex).toBeGreaterThanOrEqual(0);
    expect(stopIndex).toBeGreaterThanOrEqual(0);
    expect(lines[outcomeIndex + 1]).toBe("Warning:".padEnd(14) + S1);
    expect(lines[outcomeIndex + 2]).toBe("Warning:".padEnd(14) + S2);
    expect(outcomeIndex + 2).toBeLessThan(stopIndex);
    expect(stderr).toBe("");
  });

  test("K2: knob-scope warnings print before inert-knob warnings", async () => {
    const { code, stdout, stderr } = await runApplyProfile(
      dryRunPayload({ scope: [S1], inert: [I1] }),
      DRY_ARGV,
    );

    expect(code).toBe(0);
    const lines = stdout.split("\n");
    const outcomeIndex = lines.findIndex((line) => line.startsWith("Outcome:"));
    expect(outcomeIndex).toBeGreaterThanOrEqual(0);
    expect(lines[outcomeIndex + 1]).toBe("Warning:".padEnd(14) + S1);
    expect(lines[outcomeIndex + 2]).toBe("Warning:".padEnd(14) + I1);
    expect(stderr).toBe("");
  });

  test("K3: a refusal prints scope and inert warnings after the refusal on stderr", async () => {
    const { code, stdout, stderr } = await runApplyProfile(
      refusalPayload({ scope: [S1], inert: [I1] }),
      DRY_ARGV,
    );

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      "residency apply-profile: Cooldown: switch cooldown active\n" +
        `residency apply-profile: warning: ${S1}\n` +
        `residency apply-profile: warning: ${I1}\n`,
    );
  });

  test("K4: a failed wet step keeps its failure line first and scope warnings last", async () => {
    const payload: Record<string, unknown> = {
      ok: false,
      outcome: "failed",
      dryRun: false,
      node: "local",
      from: "chat",
      to: "code",
      steps: [{ action: "fence", workload: "a", status: "failed", detail: "SessionsActive: s1" }],
      deferred: [],
      knobScopeWarnings: [S1],
    };

    const { code, stderr } = await runApplyProfile(payload, WET_ARGV);

    expect(code).toBe(1);
    const lines = stderr.trimEnd().split("\n");
    expect(
      lines[0]?.startsWith("residency apply-profile: failed: fence a: SessionsActive: s1"),
    ).toBe(true);
    expect(lines.at(-1)).toBe(`residency apply-profile: warning: ${S1}`);
  });

  test("K5: the renderer prints knob-scope warnings directly", () => {
    const output = renderResidencyApplyProfile(
      { node: "local", to: "code", from: "chat" },
      {
        ok: true,
        outcome: "dry-run",
        dryRun: true,
        node: "local",
        from: "chat",
        to: "code",
        steps: [{ action: "stop", workload: "a", status: "planned" }],
        deferred: [],
        knobScopeWarnings: [S1],
      },
    );

    expect(output).toContain("Warning:".padEnd(14) + S1);
  });

  test("G1: --json passes knob-scope warnings through without warning text lines", async () => {
    const { code, stdout, stderr } = await runApplyProfile(dryRunPayload({ scope: [S1] }), [
      ...DRY_ARGV,
      "--json",
    ]);

    expect(code).toBe(0);
    expect((JSON.parse(stdout) as { knobScopeWarnings?: unknown }).knobScopeWarnings).toEqual([S1]);
    expect(stdout).not.toContain("Warning:");
    expect(stderr).toBe("");
  });

  test("G2: absent or empty knob-scope warnings add no warning text", async () => {
    for (const payload of [
      dryRunPayload(),
      dryRunPayload({ scope: [] }),
      refusalPayload(),
      refusalPayload({ scope: [] }),
    ]) {
      const { stdout, stderr } = await runApplyProfile(payload, DRY_ARGV);

      expect(stdout).not.toContain("Warning:");
      expect(stdout).not.toContain(": warning:");
      expect(stderr).not.toContain("Warning:");
      expect(stderr).not.toContain(": warning:");
    }
  });
});
