import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSystemdUnit } from "../src/commands/agent-install/systemd-template.js";
import { runDoctor } from "../src/commands/doctor.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

/**
 * `llamactl doctor [units]` — the agent half of the #806 KillMode
 * contract. An agent can survive KillMode=mixed only while engines are
 * launched in their own systemd scopes; LLAMACTL_ENGINE_SCOPE=off puts
 * them back in the agent cgroup. Fixtures are plain files in a temp
 * unit dir injected via DoctorDeps.units — no systemd, no real home
 * dir, no sleeps.
 */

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

function expectAgentKillModeQuiet(out: string): void {
  expect(out).not.toContain("llamactl-agent.service KillMode");
  expect(out).not.toContain("LLAMACTL_ENGINE_SCOPE");
}

describe("doctor [units] agent KillMode probe (#806)", () => {
  let unitDir: string;

  beforeEach(() => {
    unitDir = mkdtempSync(join(tmpdir(), "doctor-unit-agent-killmode-"));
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

  function writeAgentUnit(
    content = buildAgentUnit({ LLAMACTL_ENGINE_SCOPE: "off" }, "mixed"),
  ): void {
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
    extraArgs: string[],
    platform: "linux" | "darwin" = "linux",
  ): Promise<{ result: number; out: string }> {
    return captureStdout(() =>
      runDoctor(
        ["--skip=agent", "--skip=docker", "--skip=kubernetes", "--skip=secrets", ...extraArgs],
        { units: { platform, unitDir } },
      ),
    );
  }

  test("A1: warns when a mixed agent unit disables engine scopes", async () => {
    writeAgentUnit();

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) =>
      warning.includes("llamactl-agent.service KillMode=mixed (llamactl-agent.service)"),
    );
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
    expect(line ?? "").toContain("#806");
  });

  test("A2: names the drop-in sources for KillMode and the scope opt-out", async () => {
    writeAgentUnit(buildAgentUnit({}, "process"));
    writeDropIn(
      "llamactl-agent.service",
      "10-env.conf",
      "[Service]\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );
    writeDropIn("llamactl-agent.service", "20-km.conf", "[Service]\nKillMode=mixed\n");

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) =>
      warning.includes("llamactl-agent.service.d/20-km.conf"),
    );
    expect(line).toBeDefined();
    expect(line ?? "").toContain("KillMode=mixed");
    expect(line ?? "").toContain("llamactl-agent.service.d/10-env.conf");
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
  });

  test("A3: warns when a scope-opt-out agent unit sets no KillMode", async () => {
    writeAgentUnit(
      buildAgentUnit({ LLAMACTL_ENGINE_SCOPE: "off" }, "process").replace("KillMode=process\n", ""),
    );

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(1);
    expect(out).toContain("llamactl-agent.service sets no KillMode");
  });

  test("A4: reads a scope opt-out from an optional EnvironmentFile", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    const envFile = join(unitDir, "agent.env");
    writeFileSync(envFile, 'export LLAMACTL_ENGINE_SCOPE="off"\n');
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      `[Service]\nEnvironmentFile=-${envFile}\n`,
    );

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes(envFile));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
  });

  test("A5: --help documents the LLAMACTL_ENGINE_SCOPE=off hazard", async () => {
    const { result, out } = await captureStdout(() => runDoctor(["--help"]));

    expect(result).toBe(0);
    expect(out).toContain("LLAMACTL_ENGINE_SCOPE=off");
  });

  test("G1: a mixed agent unit without a scope opt-out stays quiet", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G2: KillMode=process with engine scopes disabled stays quiet", async () => {
    writeAgentUnit(buildAgentUnit({ LLAMACTL_ENGINE_SCOPE: "off" }, "process"));

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G3: an empty Environment drop-in resets the scope opt-out", async () => {
    writeAgentUnit();
    writeDropIn("llamactl-agent.service", "20-reset.conf", "[Service]\nEnvironment=\n");

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G4: a later EnvironmentFile can turn engine scopes back on", async () => {
    writeAgentUnit();
    const envFile = join(unitDir, "agent-on.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=on\n");
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      `[Service]\nEnvironmentFile=${envFile}\n`,
    );

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G5: the scope comparison is exact and case-sensitive", async () => {
    writeAgentUnit(buildAgentUnit({ LLAMACTL_ENGINE_SCOPE: "OFF" }, "mixed"));

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G6: a missing optional EnvironmentFile is ignored", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    const missing = join(unitDir, "missing.env");
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      `[Service]\nEnvironmentFile=-${missing}\n`,
    );

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expect(out).not.toContain("probe errored");
  });

  test("G7: --skip=units and non-Linux hosts suppress the probe", async () => {
    writeAgentUnit();

    const skipped = await runWithUnits(["--skip=units"]);
    expect(skipped.result).toBe(0);
    expectAgentKillModeQuiet(skipped.out);

    const darwin = await runWithUnits([], "darwin");
    expect(darwin.result).toBe(0);
    expectAgentKillModeQuiet(darwin.out);
  });

  test("G8: scope assignments outside [Service] and in comments do not count", async () => {
    const unit = buildAgentUnit({}, "mixed")
      .replace("[Service]\n", "Environment=LLAMACTL_ENGINE_SCOPE=off\n\n[Service]\n")
      .replace(
        "KillMode=mixed\n",
        "KillMode=mixed\n# Environment=LLAMACTL_ENGINE_SCOPE=off\n;Environment=LLAMACTL_ENGINE_SCOPE=off\n",
      );
    writeAgentUnit(unit);

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G9: KillMode=none with engine scopes disabled stays quiet", async () => {
    writeAgentUnit();
    writeDropIn("llamactl-agent.service", "20-km.conf", "[Service]\nKillMode=none\n");

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G10: an empty EnvironmentFile drop-in resets earlier env files", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    const envFile = join(unitDir, "agent-off.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      `[Service]\nEnvironmentFile=${envFile}\n`,
    );
    writeDropIn("llamactl-agent.service", "20-reset.conf", "[Service]\nEnvironmentFile=\n");

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G11: an EnvironmentFile path with a % specifier is not read literally", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    const specifierPath = join(unitDir, "%i.env");
    writeFileSync(specifierPath, "LLAMACTL_ENGINE_SCOPE=off\n");
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      `[Service]\nEnvironmentFile=-${specifierPath}\n`,
    );

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });
});
