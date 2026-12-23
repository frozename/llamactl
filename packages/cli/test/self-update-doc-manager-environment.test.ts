// Part of #806: docs/self-update.md describes the systemd user manager environment and EnvironmentFile specifier checks
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { checkAgentKillModeEngineScope } from "../src/commands/doctor-units.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../..");
const doc = readFileSync(resolve(REPO, "docs/self-update.md"), "utf8");
const unitDirs: string[] = [];

afterAll(() => {
  for (const unitDir of unitDirs) {
    rmSync(unitDir, { force: true, recursive: true });
  }
});

function freshUnitDir(): string {
  const unitDir = mkdtempSync(join(tmpdir(), "llamactl-doc-manager-env-"));
  unitDirs.push(unitDir);
  return unitDir;
}

function managersSection(): string {
  const start = doc.indexOf("## Service managers");
  const end = doc.indexOf("## Configuration");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

function writeAgentUnit(unitDir: string, content: string): void {
  writeFileSync(join(unitDir, "llamactl-agent.service"), content);
}

describe("docs/self-update.md systemd user manager environment", () => {
  test("D1: documents the install-systemd manager environment read", () => {
    const section = managersSection();
    expect(section).toContain(
      "a live `--kill-mode=mixed` install reads `systemctl --user show-environment` before it copies the binary or probes the cgroup",
    );
    expect(section).toContain("an empty drop-in `Environment=` falls back to it");
    expect(section).toContain("`systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE`");
    expect(section).toContain(
      "it refuses when `systemctl --user show-environment` fails, recommending `--kill-mode=process`",
    );
    expect(section).toContain("`--dry-run` skips this read too");
  });

  test("D2: documents install-systemd EnvironmentFile specifier expansion", () => {
    const section = managersSection();
    expect(section).toContain(
      "In drop-in `EnvironmentFile=` paths it expands `%h`, `%u`, `%U`, `%t`, `%i`/`%I` and `%%`",
    );
    expect(section).toContain(
      "and refuses a path with any other specifier or one it cannot resolve",
    );
  });

  test("D3: documents the update manager environment warning", () => {
    const section = managersSection();
    expect(section).toContain(
      "When the agent unit sets no `LLAMACTL_ENGINE_SCOPE` itself, `--check` and `--apply` read `systemctl --user show-environment`",
    );
    expect(section).toContain(
      "A value set in the unit, either way, wins over the manager's and skips the read",
    );
    expect(section).toContain("when the manager environment cannot be read the warning is skipped");
  });

  test("D4: documents the doctor manager environment and specifier behavior", () => {
    const section = managersSection();
    expect(section).toContain(
      "`EnvironmentFile=` paths have `%h`, `%u`, `%U`, `%t`, `%i`/`%I` and `%%` expanded",
    );
    expect(section).toContain(
      "the check reads `systemctl --user show-environment` and uses the systemd user manager environment's value",
    );
    expect(section).toContain(
      "For a value from the manager environment, the warning names the `systemd user manager environment` instead",
    );
  });
});

describe("systemd user manager environment source tie-in", () => {
  test("T1: install-systemd reads and fail-closes on the manager environment", () => {
    const source = readFileSync(
      resolve(REPO, "packages/cli/src/commands/agent-install/systemd.ts"),
      "utf8",
    );

    expect(source).toContain('"systemctl", ["--user", "show-environment"]');
    expect(source).toContain(
      "set in the systemd user manager environment; see systemctl --user show-environment",
    );
    expect(source).toContain("cannot read the systemd user manager environment");
  });

  test("T2: update skips the manager read when the unit sets a value or the read fails", () => {
    const source = readFileSync(
      resolve(REPO, "packages/cli/src/commands/update/session.ts"),
      "utf8",
    );

    expect(source).toContain('if (Object.hasOwn(agent.env, "LLAMACTL_ENGINE_SCOPE")) return [];');
    expect(source).toContain("if (shown.code !== 0) return [];");
  });

  test("T3: doctor warns when the manager environment disables engine scopes", () => {
    const unitDir = freshUnitDir();
    writeAgentUnit(unitDir, "[Service]\nExecStart=/bin/true\nKillMode=mixed\n");

    const results = checkAgentKillModeEngineScope({
      platform: "linux",
      unitDir,
      managerEnvironment: () => "LLAMACTL_ENGINE_SCOPE=on\nLLAMACTL_ENGINE_SCOPE=off\n",
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain("systemd user manager environment");
    expect(results[0]?.fix).toContain("systemctl --user unset-environment LLAMACTL_ENGINE_SCOPE");
  });

  test("T4: doctor stays quiet when the manager environment cannot be read", () => {
    const unitDir = freshUnitDir();
    writeAgentUnit(unitDir, "[Service]\nExecStart=/bin/true\nKillMode=mixed\n");

    expect(
      checkAgentKillModeEngineScope({
        platform: "linux",
        unitDir,
        managerEnvironment: () => null,
      }),
    ).toEqual([]);
  });

  test("T5: a unit-level value wins without reading the manager environment", () => {
    const unitDir = freshUnitDir();
    writeAgentUnit(
      unitDir,
      "[Service]\nExecStart=/bin/true\nKillMode=mixed\nEnvironment=LLAMACTL_ENGINE_SCOPE=on\n",
    );
    let calls = 0;

    const results = checkAgentKillModeEngineScope({
      platform: "linux",
      unitDir,
      managerEnvironment: () => {
        calls += 1;
        return "LLAMACTL_ENGINE_SCOPE=off\n";
      },
    });

    expect(results).toEqual([]);
    expect(calls).toBe(0);
  });

  test("T6: doctor expands %h in EnvironmentFile paths", () => {
    const home = freshUnitDir();
    writeFileSync(join(home, "scope.env"), "LLAMACTL_ENGINE_SCOPE=off\n");
    const unitDir = freshUnitDir();
    writeAgentUnit(
      unitDir,
      "[Service]\nExecStart=/bin/true\nKillMode=mixed\nEnvironmentFile=%h/scope.env\n",
    );

    const results = checkAgentKillModeEngineScope({
      platform: "linux",
      unitDir,
      env: { HOME: home },
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain(join(home, "scope.env"));
  });

  test("T7: doctor skips an EnvironmentFile path with an unsupported specifier", () => {
    const home = freshUnitDir();
    // A scope-setting file sits wherever %h%N/scope.env would land if %N were
    // dropped (<home>/scope.env) or kept literally (<home>%N/scope.env), so
    // only skipping the whole path keeps the check silent.
    writeFileSync(join(home, "scope.env"), "LLAMACTL_ENGINE_SCOPE=off\n");
    const literalDir = `${home}%N`;
    unitDirs.push(literalDir);
    mkdirSync(literalDir);
    writeFileSync(join(literalDir, "scope.env"), "LLAMACTL_ENGINE_SCOPE=off\n");
    const unitDir = freshUnitDir();
    writeAgentUnit(
      unitDir,
      "[Service]\nExecStart=/bin/true\nKillMode=mixed\nEnvironmentFile=%h%N/scope.env\n",
    );

    expect(
      checkAgentKillModeEngineScope({
        platform: "linux",
        unitDir,
        env: { HOME: home },
      }),
    ).toEqual([]);
  });
});
