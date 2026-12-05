import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkAgentKillModeEngineScope,
  checkControllerKillMode,
  checkUnitOomScores,
  type UnitOomProbeOptions,
} from "../src/commands/doctor-units.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

/**
 * `llamactl doctor [units]` — #806 continuation coverage. systemd joins
 * a trailing backslash with the next line before key parsing, so a
 * KillMode, Environment or EnvironmentFile split across lines still
 * counts. Fixtures are temp files only: no systemd, no sleeps.
 */

const AGENT_UNIT = "llamactl-agent.service";
const CONTROLLER_UNIT = "llamactl-controller.service";

describe("doctor [units] systemd line continuations (#806)", () => {
  let unitDir: string;

  beforeEach(() => {
    unitDir = mkdtempSync(join(tmpdir(), "doctor-unit-continuations-"));
  });

  afterEach(() => {
    rmSync(unitDir, { force: true, recursive: true });
  });

  function probeOpts(): UnitOomProbeOptions {
    return { platform: "linux", unitDir, managerEnvironment: () => null };
  }

  function writeUnit(name: string, content: string): void {
    writeFileSync(join(unitDir, name), content);
  }

  function writeDropIn(unit: string, file: string, content: string): void {
    const dropInDir = join(unitDir, `${unit}.d`);
    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(join(dropInDir, file), content);
  }

  function writeAgentUnit(content = "[Service]\nKillMode=mixed\n"): void {
    writeUnit(AGENT_UNIT, content);
  }

  test("R1: a continued Environment assignment keeps the scope opt-out", () => {
    writeAgentUnit();
    writeDropIn(
      AGENT_UNIT,
      "scope.conf",
      "[Service]\nEnvironment=FOO=1 \\\n  LLAMACTL_ENGINE_SCOPE=off\n",
    );

    const results = checkAgentKillModeEngineScope(probeOpts());

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain(
      "LLAMACTL_ENGINE_SCOPE=off (llamactl-agent.service.d/scope.conf)",
    );
  });

  test("R2: the value may start on the continuation line", () => {
    writeAgentUnit();
    writeDropIn(AGENT_UNIT, "scope.conf", "[Service]\nEnvironment=\\\nLLAMACTL_ENGINE_SCOPE=off\n");

    const results = checkAgentKillModeEngineScope(probeOpts());

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain(
      "LLAMACTL_ENGINE_SCOPE=off (llamactl-agent.service.d/scope.conf)",
    );
  });

  test("R3: a comment inside a continuation is dropped", () => {
    writeAgentUnit();
    writeDropIn(
      AGENT_UNIT,
      "scope.conf",
      "[Service]\nEnvironment=FOO=1 \\\n# note\n  LLAMACTL_ENGINE_SCOPE=off\n",
    );

    const results = checkAgentKillModeEngineScope(probeOpts());

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain(
      "LLAMACTL_ENGINE_SCOPE=off (llamactl-agent.service.d/scope.conf)",
    );
  });

  test("R4: a continued EnvironmentFile path is read and named as the source", () => {
    writeAgentUnit();
    const envFile = join(unitDir, "scope.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");
    writeDropIn(AGENT_UNIT, "scope.conf", `[Service]\nEnvironmentFile=\\\n  ${envFile}\n`);

    const results = checkAgentKillModeEngineScope(probeOpts());

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain(`LLAMACTL_ENGINE_SCOPE=off (${envFile})`);
  });

  test("R5: a continued KillMode=mixed drop-in overrides KillMode=process", () => {
    writeAgentUnit("[Service]\nKillMode=process\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n");
    writeDropIn(AGENT_UNIT, "killmode.conf", "[Service]\nKillMode=\\\n  mixed\n");

    const results = checkAgentKillModeEngineScope(probeOpts());

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain(
      "KillMode=mixed (llamactl-agent.service.d/killmode.conf)",
    );
  });

  test("R6: a continued KillMode=process drop-in makes the controller pass", () => {
    writeUnit(CONTROLLER_UNIT, "[Service]\nKillMode=mixed\n");
    writeDropIn(CONTROLLER_UNIT, "killmode.conf", "[Service]\nKillMode=\\\n  process\n");

    const results = checkControllerKillMode(probeOpts());

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("ok");
    expect(results[0]?.message).toContain(
      "KillMode=process (llamactl-controller.service.d/killmode.conf)",
    );
  });

  test("R7: a continued OOMScoreAdjust is parsed as an integer", () => {
    writeUnit(CONTROLLER_UNIT, "[Service]\nOOMScoreAdjust=\\\n  100\n");

    const results = checkUnitOomScores(probeOpts());
    const controller = results.find((result) => result.message.includes(CONTROLLER_UNIT));

    expect(controller).toBeDefined();
    expect(controller?.status).toBe("ok");
    expect(controller?.message).toContain("OOMScoreAdjust=100");
  });

  test("R8: CRLF line endings still join a continuation", () => {
    writeAgentUnit("[Service]\r\nKillMode=mixed\r\n");
    writeDropIn(
      AGENT_UNIT,
      "scope.conf",
      "[Service]\r\nEnvironment=FOO=1 \\\r\n  LLAMACTL_ENGINE_SCOPE=off\r\n",
    );

    const results = checkAgentKillModeEngineScope(probeOpts());

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain(
      "LLAMACTL_ENGINE_SCOPE=off (llamactl-agent.service.d/scope.conf)",
    );
  });

  test("G1: an escaped trailing backslash is not a continuation", () => {
    writeAgentUnit();
    writeDropIn(
      AGENT_UNIT,
      "scope.conf",
      "[Service]\nEnvironment=FOO=a\\\\\nLLAMACTL_ENGINE_SCOPE=off\n",
    );

    expect(checkAgentKillModeEngineScope(probeOpts())).toEqual([]);
  });

  test("G2: an empty line ends a continuation", () => {
    writeAgentUnit();
    writeDropIn(
      AGENT_UNIT,
      "scope.conf",
      "[Service]\nEnvironment=FOO=1 \\\n\nLLAMACTL_ENGINE_SCOPE=off\n",
    );

    expect(checkAgentKillModeEngineScope(probeOpts())).toEqual([]);
  });

  test("G3: a continuation absorbed in [Unit] does not count", () => {
    writeAgentUnit(
      "[Unit]\nDescription=x \\\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n[Service]\nKillMode=mixed\n",
    );

    expect(checkAgentKillModeEngineScope(probeOpts())).toEqual([]);
  });
});
