import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSystemdUnit } from "../src/commands/agent-install/systemd-template.js";
import { runDoctor } from "../src/commands/doctor.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

/**
 * `llamactl doctor [units]` — EnvironmentFile specifier expansion for
 * the #806 agent KillMode probe. systemd expands %h/%u/%U/%t (and %%
 * for a literal percent) before reading EnvironmentFile entries; these
 * fixtures use injected HOME/USER/uid/XDG_RUNTIME_DIR values instead of
 * the host environment.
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

describe("doctor [units] agent KillMode EnvironmentFile specifiers (#806)", () => {
  let unitDir: string;
  let home: string;

  beforeEach(() => {
    unitDir = mkdtempSync(join(tmpdir(), "doctor-unit-agent-killmode-specifiers-unit-"));
    home = mkdtempSync(join(tmpdir(), "doctor-unit-agent-killmode-specifiers-home-"));
  });

  afterEach(() => {
    rmSync(unitDir, { force: true, recursive: true });
    rmSync(home, { force: true, recursive: true });
  });

  function writeUnit(name: string, content: string): void {
    writeFileSync(join(unitDir, name), content);
  }

  function writeDropIn(unit: string, file: string, content: string): void {
    const dropInDir = join(unitDir, `${unit}.d`);
    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(join(dropInDir, file), content);
  }

  function writeAgentUnit(content: string): void {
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

  function runWithUnits(extraEnv: Record<string, string> = {}): Promise<{
    result: number;
    out: string;
  }> {
    return captureStdout(() =>
      runDoctor(["--skip=agent", "--skip=docker", "--skip=kubernetes", "--skip=secrets"], {
        units: {
          platform: "linux",
          unitDir,
          env: { HOME: home, USER: "tester", ...extraEnv },
          uid: 501,
        },
      }),
    );
  }

  test("S1: expands %h in an EnvironmentFile path", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%h/scope.env\n",
    );
    const envFile = join(home, "scope.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");

    const { result, out } = await runWithUnits();

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes(envFile));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
    expect(line ?? "").toContain("KillMode=mixed");
  });

  test("S2: expands %h, %u and %U in an optional EnvironmentFile path", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=-%h/%u-%U.env\n",
    );
    const envFile = join(home, "tester-501.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");

    const { result, out } = await runWithUnits();

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes(envFile));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
    expect(line ?? "").toContain("KillMode=mixed");
  });

  test("S3: expands %t from the injected XDG_RUNTIME_DIR", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    const runtimeDir = join(home, "run");
    mkdirSync(runtimeDir, { recursive: true });
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%t/scope.env\n",
    );
    const envFile = join(runtimeDir, "scope.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");

    const { result, out } = await runWithUnits({ XDG_RUNTIME_DIR: runtimeDir });

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes(envFile));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
    expect(line ?? "").toContain("KillMode=mixed");
  });

  test("S4: unescapes %% in a generated EnvironmentFile path", async () => {
    const envFile = join(home, "100%.env");
    const unit = buildSystemdUnit({
      scope: "user",
      execPath: "/opt/llamactl/bin/llamactl",
      args: ["agent", "serve"],
      env: {},
      envFiles: [envFile],
      killMode: "mixed",
    });
    expect(unit).toContain("100%%.env");
    writeAgentUnit(unit);
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");

    const { result, out } = await runWithUnits();

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes(envFile));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
    expect(line ?? "").toContain("KillMode=mixed");
  });

  test("S5: an expanded EnvironmentFile can override the inline scope opt-out", async () => {
    writeAgentUnit(buildAgentUnit({ LLAMACTL_ENGINE_SCOPE: "off" }, "mixed"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%h/scope-on.env\n",
    );
    writeFileSync(join(home, "scope-on.env"), "LLAMACTL_ENGINE_SCOPE=on\n");

    const { result, out } = await runWithUnits();

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("S6: expands %i to empty for the non-template agent unit", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%h/scope%i.env\n",
    );
    const envFile = join(home, "scope.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");

    const { result, out } = await runWithUnits();

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes(envFile));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
    expect(line ?? "").toContain("KillMode=mixed");
  });

  test("S7: expands %I to empty for the non-template agent unit", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%h/scope%I.env\n",
    );
    const envFile = join(home, "scope.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");

    const { result, out } = await runWithUnits();

    expect(result).toBe(1);
    const line = warningLines(out).find((warning) => warning.includes(envFile));
    expect(line).toBeDefined();
    expect(line ?? "").toContain("LLAMACTL_ENGINE_SCOPE=off");
    expect(line ?? "").toContain("KillMode=mixed");
  });

  test("G1: %t stays quiet when XDG_RUNTIME_DIR is not injected", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%t/scope.env\n",
    );

    const { result, out } = await runWithUnits();

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
    expect(out).not.toContain("probe errored");
  });

  test("G2: an unknown specifier stays quiet without a probe error", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%N/scope.env\n",
    );

    const { result, out } = await runWithUnits();

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
    expect(out).not.toContain("probe errored");
  });

  test("G3: KillMode=process stays quiet even when %h disables engine scopes", async () => {
    writeAgentUnit(buildAgentUnit({}, "process"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%h/scope.env\n",
    );
    writeFileSync(join(home, "scope.env"), "LLAMACTL_ENGINE_SCOPE=off\n");

    const { result, out } = await runWithUnits();

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });

  test("G4: a mixed unit stays quiet when the %h file enables engine scopes", async () => {
    writeAgentUnit(buildAgentUnit({}, "mixed"));
    writeDropIn(
      "llamactl-agent.service",
      "10-envfile.conf",
      "[Service]\nEnvironmentFile=%h/scope.env\n",
    );
    writeFileSync(join(home, "scope.env"), "LLAMACTL_ENGINE_SCOPE=on\n");

    const { result, out } = await runWithUnits();

    expect(result).toBe(0);
    expectAgentKillModeQuiet(out);
  });
});
