// A systemd unit that omits KillMode cannot prove a stop is engine-safe; the
// preflight must fail closed before the update touches the checkout.
import { describe, expect, test } from "bun:test";

import { runUpdate } from "../src/commands/update/index.js";
import {
  AGENT_UNIT,
  CONTROLLER_UNIT,
  fakeDeps,
  HISTORY,
  makeWorld,
  type World,
} from "./update-fakes.js";

interface Report {
  result: string;
  refusals: string[];
  steps: { step: string; ok: boolean; detail: string; warnings: string[] }[];
  rollbackSteps: { step: string; ok: boolean; detail: string; warnings: string[] }[];
  finalStart: { step: string; ok: boolean; detail: string } | null;
  error: string | null;
}

async function run(
  w: World,
  args: string[],
): Promise<{ code: number; report: Report; log: string }> {
  const { deps, out } = fakeDeps(w);
  const code = await runUpdate([...args, "--json"], deps);
  return {
    code,
    report: JSON.parse(out.stdout) as Report,
    log: `${out.log.join("\n")}\n${out.stderr}`,
  };
}

function blankKillMode(w: World, unit: string): World {
  const u = w.units.get(unit);
  if (u !== undefined) u.killMode = "";
  return w;
}

/** A worker node: the controller unit is installed but not running locally. */
function agentOnlyWorld(): World {
  const w = makeWorld();
  const controller = w.units.get(CONTROLLER_UNIT);
  if (controller !== undefined) controller.active = false;
  return w;
}

function expectMissingKillModeRefusal(report: Report, unit: string): void {
  const refusal = report.refusals.find((r) => r.includes(unit));
  expect(refusal).toBeDefined();
  expect(refusal ?? "").toContain("reports no KillMode");
  expect(refusal ?? "").toContain("KillMode=process");
}

describe("KillMode preflight fails closed", () => {
  test("refuses --apply when the agent unit reports no KillMode", async () => {
    const w = blankKillMode(makeWorld(), AGENT_UNIT);

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(1);
    expect(report.result).toBe("refused");
    expect(w.events).toEqual([]);
    expect(w.files.has(HISTORY)).toBe(false);
    expectMissingKillModeRefusal(report, AGENT_UNIT);
  });

  test("refuses --apply when the controller unit reports no KillMode", async () => {
    const w = blankKillMode(makeWorld(), CONTROLLER_UNIT);

    const { code, report } = await run(w, ["--apply"]);

    expect(code).toBe(1);
    expect(report.result).toBe("refused");
    expect(w.events).toEqual([]);
    expect(w.files.has(HISTORY)).toBe(false);
    expectMissingKillModeRefusal(report, CONTROLLER_UNIT);
  });

  test("refuses --apply --agent-only when the agent unit reports no KillMode", async () => {
    const w = blankKillMode(agentOnlyWorld(), AGENT_UNIT);

    const { code, report } = await run(w, ["--apply", "--agent-only"]);

    expect(code).toBe(1);
    expect(report.result).toBe("refused");
    expect(w.events).toEqual([]);
    expect(w.files.has(HISTORY)).toBe(false);
    expectMissingKillModeRefusal(report, AGENT_UNIT);
  });

  test("a check run reports the missing KillMode refusal", async () => {
    const w = blankKillMode(makeWorld(), AGENT_UNIT);

    const { code, report } = await run(w, ["--check"]);

    expect(code).toBe(0);
    expect(report.result).toBe("check");
    expect(w.events).toEqual([]);
    expectMissingKillModeRefusal(report, AGENT_UNIT);
  });
});

describe("KillMode preflight regression pins", () => {
  test("KillMode=process is not refused", async () => {
    const w = makeWorld();

    const { code, report } = await run(w, ["--apply"]);

    expect(report.refusals.filter((r) => r.includes("KillMode"))).toEqual([]);
    expect(code).toBe(0);
  });

  test("KillMode=mixed with only the unit's main pid in its cgroup is not refused", async () => {
    const w = makeWorld();
    const agent = w.units.get(AGENT_UNIT);
    if (agent !== undefined) agent.killMode = "mixed";

    const { code, report } = await run(w, ["--apply"]);

    expect(report.refusals.filter((r) => r.includes("KillMode"))).toEqual([]);
    expect(code).toBe(0);
    expect(w.events).toContain(`restart ${AGENT_UNIT}`);
  });
});
