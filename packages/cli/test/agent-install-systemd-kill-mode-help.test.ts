import { describe, expect, test } from "bun:test";

import {
  INSTALL_SYSTEMD_USAGE,
  parseInstallSystemdFlags,
} from "../src/commands/agent-install/systemd.js";

const FIRST_LINE =
  "  --kill-mode=process|mixed    default: process (keep engines alive across restart)";

function killModeBlock(): string {
  const start = INSTALL_SYSTEMD_USAGE.indexOf("  --kill-mode=process|mixed");
  const end = INSTALL_SYSTEMD_USAGE.indexOf("  --scope=user|system");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  expect(start).toBeLessThan(end);
  return INSTALL_SYSTEMD_USAGE.slice(start, end);
}

function flat(s: string): string {
  return s.replaceAll(/\s+/g, " ");
}

describe("install-systemd --kill-mode help", () => {
  test("help names the --scope=system refusal the parser enforces", () => {
    const parsed = parseInstallSystemdFlags(["--kill-mode=mixed", "--scope=system"]);
    expect("error" in parsed).toBe(true);
    if ("error" in parsed) expect(parsed.error).toContain("--scope=system");

    expect(flat(killModeBlock())).toContain("refused with --scope=system");
  });

  test("help names the LLAMACTL_ENGINE_SCOPE=off refusal and its sources", () => {
    const parsed = parseInstallSystemdFlags([
      "--kill-mode=mixed",
      "--env=LLAMACTL_ENGINE_SCOPE=off",
    ]);
    expect("error" in parsed).toBe(true);
    if ("error" in parsed) expect(parsed.error).toContain("LLAMACTL_ENGINE_SCOPE=off");

    expect(flat(killModeBlock())).toContain(
      "LLAMACTL_ENGINE_SCOPE=off (from --env, an --env-file, a drop-in or the systemd user manager environment)",
    );
  });

  test("help names the cgroup and unreadable-input refusals precisely", () => {
    const block = flat(killModeBlock());
    expect(block).toContain("holds a process besides the main one");
    expect(block).toContain(
      "a drop-in, the systemd user manager environment or the agent cgroup cannot be read",
    );
  });

  test("help names the unresolvable drop-in EnvironmentFile= specifier refusal", () => {
    expect(flat(killModeBlock())).toContain(
      "when a drop-in EnvironmentFile= uses a systemd specifier it cannot resolve " +
        "(only %U, %h, %u, %t, %i, %I and %% are supported)",
    );
  });

  test("help says unreadable environment files are skipped, not refused", () => {
    expect(flat(killModeBlock())).toContain(
      "An unreadable --env-file or drop-in EnvironmentFile= " +
        '(with or without a leading "-") is skipped, not refused.',
    );
  });

  test("help says what --dry-run skips", () => {
    expect(flat(killModeBlock())).toContain(
      "--dry-run skips the drop-in, manager environment and cgroup checks.",
    );
  });

  test("help says both --dry-run and live installs warn, and gives the require advice", () => {
    expect(flat(killModeBlock())).toContain(
      "Once the checks pass, both --dry-run and live installs warn unless " +
        'LLAMACTL_ENGINE_SCOPE is exactly "require"; add ' +
        "--env=LLAMACTL_ENGINE_SCOPE=require to refuse unscoped engine launches instead.",
    );
  });

  test("kill-mode first line is unchanged and continuation lines align", () => {
    const lines = killModeBlock()
      .split("\n")
      .filter((line) => line !== "");
    expect(lines[0]).toBe(FIRST_LINE);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines.slice(1)) {
      expect(line).toMatch(/^ {32}\S/);
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });

  test("keeps the kill-mode summary pinned by the engine-scope docs test", () => {
    expect(INSTALL_SYSTEMD_USAGE).toContain("--kill-mode=process|mixed");
    expect(INSTALL_SYSTEMD_USAGE).toContain("default: process");
  });
});
