// The pre-apply health gate (`healthProblems`): an inactive unit, an agent
// whose /healthz does not answer and a model host that is not ready each block
// --apply, an unloaded unit is skipped along with its endpoint, and the
// controller's line is the only one that hints at --agent-only.
import { describe, expect, test } from "bun:test";

import { defaultUpdateDeps } from "../src/commands/update/deps.js";
import { parseUpdateFlags } from "../src/commands/update/flags.js";
import { healthProblems, openSession } from "../src/commands/update/session.js";
import { AGENT_UNIT, CONTROLLER_UNIT, fakeDeps, makeWorld, type World } from "./update-fakes.js";

/** The agent endpoint makeWorld's agent.yaml describes. */
const AGENT_URL = "https://127.0.0.1:17843";
const CONTROLLER_DOWN = `${CONTROLLER_UNIT} is not active (if this worker node's controller is handed to a central one, rerun with --agent-only)`;

/** Why `--apply` would refuse this simulated host, from a real Session. */
async function health(w: World): Promise<string[]> {
  const flags = parseUpdateFlags(["--check"]);
  if ("error" in flags) throw new Error(flags.error);
  const session = await openSession(flags, { ...defaultUpdateDeps(), ...fakeDeps(w).deps });
  return healthProblems(session);
}

describe("update healthProblems", () => {
  test("a node with active units, a healthy agent and ready hosts is clean", async () => {
    expect(await health(makeWorld())).toEqual([]);
  });

  test("an inactive agent unit is reported without the --agent-only hint", async () => {
    const w = makeWorld();
    w.units.get(AGENT_UNIT)!.active = false;
    expect(await health(w)).toEqual([`${AGENT_UNIT} is not active`]);
  });

  test("an inactive controller unit points at --agent-only", async () => {
    const w = makeWorld();
    w.units.get(CONTROLLER_UNIT)!.active = false;
    expect(await health(w)).toEqual([CONTROLLER_DOWN]);
  });

  test("an agent that does not answer /healthz is reported by endpoint", async () => {
    expect(await health(makeWorld({ agentHealthy: false }))).toEqual([
      `agent ${AGENT_URL}/healthz is not ok`,
    ]);
  });

  test("an unloaded agent unit is skipped, and with it its endpoint", async () => {
    const w = makeWorld({ agentHealthy: false });
    const agent = w.units.get(AGENT_UNIT)!;
    agent.loaded = false;
    agent.active = false;
    // Nothing is probed: the unit is not installed, so its endpoint is not resolved.
    expect(await health(w)).toEqual([]);
  });

  test("every rule at once, in the order the gate reports them", async () => {
    const w = makeWorld({ agentHealthy: false });
    w.units.get(CONTROLLER_UNIT)!.active = false;
    w.units.get(AGENT_UNIT)!.active = false;
    w.hosts[0]!.ready = false;
    w.hosts.push({
      name: "seat2",
      kind: "ModelHost",
      pid: 2039340,
      host: "127.0.0.1",
      port: 18081,
      ready: false,
      idle: "idle",
    });
    expect(await health(w)).toEqual([
      CONTROLLER_DOWN,
      `${AGENT_UNIT} is not active`,
      `agent ${AGENT_URL}/healthz is not ok`,
      "model host seat (http://127.0.0.1:18080) is not ready",
      "model host seat2 (http://127.0.0.1:18081) is not ready",
    ]);
  });
});
