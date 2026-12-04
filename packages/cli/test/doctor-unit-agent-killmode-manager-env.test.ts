// Part of #806: doctor warns when the systemd user manager environment turns engine scopes off for a mixed agent unit
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSystemdUnit } from "../src/commands/agent-install/systemd-template.js";
import { runDoctor } from "../src/commands/doctor.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

function captureStdout<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);

  process.stdout.write = (s: string | Uint8Array): boolean => {
    chunks.push(typeof s === "string" ? s : String(s));
    return true;
  };
  return fn()
    .then((result) => ({ result, out: chunks.join("") }))
    .finally(() => {
      process.stdout.write = original;
    });
}

function warningLines(out: string): string[] {
  return out.split("\n").filter((line) => line.includes("⚠"));
}

function fixLines(out: string): string[] {
  return out.split("\n").filter((line) => line.includes("↳"));
}

function countingManagerEnvironment(value: string | null): {
  managerEnvironment: () => string | null;
  calls: () => number;
} {
  let calls = 0;
  return {
    managerEnvironment: (): string | null => {
      calls += 1;
      return value;
    },
    calls: () => calls,
  };
}

function expectNoEngineScopeWarnings(out: string): void {
  expect(warningLines(out).join("\n")).not.toContain("LLAMACTL_ENGINE_SCOPE");
}

describe("doctor [units] agent KillMode systemd manager environment (#806)", () => {
  let unitDir: string;

  beforeEach(() => {
    unitDir = mkdtempSync(join(tmpdir(), "doctor-unit-agent-killmode-manager-env-"));
  });

  afterEach(() => {
    rmSync(unitDir, { force: true, recursive: true });
  });

  function writeUnit(name: string, content: string): void {
    writeFileSync(join(unitDir, name), content);
  }

  function writeDropIn(unit: string, file: string, content: string): void {
    const dropInDir = join(unitDir, `${unit}.d`);
    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(join(dropInDir, file), content);
  }

  function writeAgentUnit(content = buildAgentUnit({}, "mixed")): void {
    writeUnit("llamactl-agent.service", content);
  }

  function buildAgentUnit(env: Record<string, string>, killMode: "process" | "mixed"): string {
    return buildSystemdUnit({
      scope: "user",
      execPath: "/opt/llamactl/bin/llamactl",
      args: ["agent", "serve"],
      env,
      envFiles: [],
      killMode,
    });
  }

  function runWithUnits(
    managerEnvironment: () => string | null,
    platform: "linux" | "darwin" = "linux",
  ): Promise<{ result: number; out: string }> {
    return captureStdout(() =>
      runDoctor(["--skip=agent", "--skip=docker", "--skip=kubernetes", "--skip=secrets"], {
        units: { platform, unitDir, managerEnvironment },
      }),
    );
  }

  function expectQuiet(result: number, out: string): void {
    expect(result).toBe(0);
    expectNoEngineScopeWarnings(out);
  }

  const managerOff = "HOME=/home/u\nLANG=C.UTF-8\nLLAMACTL_ENGINE_SCOPE=off\nPATH=/usr/bin\n";

  test("M1: warns when the manager environment disables scopes under KillMode=mixed", async () => {
    writeAgentUnit();
    const manager = countingManagerEnvironment(managerOff);

    const { result, out } = await runWithUnits(manager.managerEnvironment);

    expect(result).toBe(1);
    const warnings = warningLines(out);
    expect(warnings).toHaveLength(1);
    const line = warnings[0] ?? "";
    expect(line).toContain("llamactl-agent.service KillMode=mixed (llamactl-agent.service)");
    expect(line).toContain("LLAMACTL_ENGINE_SCOPE=off");
    expect(line).toContain("systemd user manager environment");
    expect(line).toContain("#806");
    const fix = fixLines(out)[0] ?? "";
    expect(fix).toContain("systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE");
    expect(fix).toContain("KillMode=process");
  });

  test("M2: warns when a no-KillMode unit inherits the manager scope opt-out", async () => {
    writeAgentUnit(
      "[Service]\nExecStart=/opt/llamactl/bin/llamactl agent serve\nOOMScoreAdjust=100\n",
    );
    const manager = countingManagerEnvironment(managerOff);

    const { result, out } = await runWithUnits(manager.managerEnvironment);

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) =>
      warning.includes("llamactl-agent.service sets no KillMode"),
    );
    expect(line).toBeDefined();
    expect(line ?? "").toContain("systemd user manager environment");
  });

  test("M3: the last duplicate manager line wins and CRLF is accepted", async () => {
    writeAgentUnit();
    const outputs = [
      "LLAMACTL_ENGINE_SCOPE=on\nLLAMACTL_ENGINE_SCOPE=off\n",
      "LLAMACTL_ENGINE_SCOPE=off\r\n",
    ];

    for (const output of outputs) {
      const manager = countingManagerEnvironment(output);

      const { result, out } = await runWithUnits(manager.managerEnvironment);

      expect(result).toBe(1);
      const line = warningLines(out).find((warning) =>
        warning.includes("LLAMACTL_ENGINE_SCOPE=off"),
      );
      expect(line).toBeDefined();
      expect(line ?? "").toContain("systemd user manager environment");
    }
  });

  test("M4: an empty Environment reset reverts to the manager scope opt-out", async () => {
    writeAgentUnit(buildAgentUnit({ LLAMACTL_ENGINE_SCOPE: "on" }, "mixed"));
    writeDropIn("llamactl-agent.service", "10-reset.conf", "[Service]\nEnvironment=\n");
    const manager = countingManagerEnvironment(managerOff);

    const { result, out } = await runWithUnits(manager.managerEnvironment);

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes("LLAMACTL_ENGINE_SCOPE=off"));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("systemd user manager environment");
  });

  test("G1: an inline unit scope-on stays quiet without reading the manager", async () => {
    writeAgentUnit(buildAgentUnit({ LLAMACTL_ENGINE_SCOPE: "on" }, "mixed"));
    const manager = countingManagerEnvironment(managerOff);

    const { result, out } = await runWithUnits(manager.managerEnvironment);

    expectQuiet(result, out);
    expect(manager.calls()).toBe(0);
  });

  test("G2: an EnvironmentFile scope-on stays quiet when the manager opts out", async () => {
    writeAgentUnit();
    const envFile = join(unitDir, "agent-scope-on.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=on\n");
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      `[Service]\nEnvironmentFile=${envFile}\n`,
    );
    const manager = countingManagerEnvironment(managerOff);

    const { result, out } = await runWithUnits(manager.managerEnvironment);

    expectQuiet(result, out);
  });

  test("G3: KillMode=process stays quiet without reading the manager", async () => {
    writeAgentUnit(buildAgentUnit({}, "process"));
    const manager = countingManagerEnvironment(managerOff);

    const { result, out } = await runWithUnits(manager.managerEnvironment);

    expectQuiet(result, out);
    expect(manager.calls()).toBe(0);
  });

  test("G4: unreadable, whitespace-padded and case-mismatched manager values stay quiet", async () => {
    writeAgentUnit();
    const outputs = [null, "LLAMACTL_ENGINE_SCOPE=off \n", "LLAMACTL_ENGINE_SCOPE=OFF\n"] as const;

    for (const output of outputs) {
      const manager = countingManagerEnvironment(output);

      const { result, out } = await runWithUnits(manager.managerEnvironment);

      expectQuiet(result, out);
    }
  });

  test("G5: darwin stays quiet without reading the manager", async () => {
    writeAgentUnit();
    const manager = countingManagerEnvironment(managerOff);

    const { result, out } = await runWithUnits(manager.managerEnvironment, "darwin");

    expectQuiet(result, out);
    expect(manager.calls()).toBe(0);
  });

  test("G6: a unit-sourced scope opt-out keeps the existing warning", async () => {
    writeAgentUnit(buildAgentUnit({ LLAMACTL_ENGINE_SCOPE: "off" }, "mixed"));
    const manager = countingManagerEnvironment(managerOff);

    const { result, out } = await runWithUnits(manager.managerEnvironment);

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes("LLAMACTL_ENGINE_SCOPE=off"));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off (llamactl-agent.service)");
    expect(line ?? "").not.toContain("systemd user manager environment");
    expect(manager.calls()).toBe(0);
  });
});
