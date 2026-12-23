// Part of #806: docs/self-update.md describes the llamactl doctor live agent cgroup process check
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { checkAgentUnitCgroup } from "../src/commands/doctor-units.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../..");
const doc = readFileSync(resolve(REPO, "docs/self-update.md"), "utf8");
const unitDirs: string[] = [];

afterAll(() => {
  for (const unitDir of unitDirs) {
    rmSync(unitDir, { force: true, recursive: true });
  }
});

function freshUnitDir(): string {
  const unitDir = mkdtempSync(join(tmpdir(), "llamactl-doc-doctor-agent-cgroup-"));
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

function writeAgentUnit(unitDir: string): void {
  writeFileSync(join(unitDir, "llamactl-agent.service"), "[Service]\nExecStart=/bin/true\n");
}

describe("docs/self-update.md doctor live agent cgroup process check", () => {
  test("D1: documents the live unit fields and cgroup process list read by doctor", () => {
    expect(managersSection()).toContain(
      "also reads the live agent unit with `systemctl --user show` (`LoadState`, `KillMode`, `MainPID`, `ControlGroup`) and that unit's `cgroup.procs`",
    );
  });

  test("D2: documents the live KillMode warning and update refusal", () => {
    const section = managersSection();
    expect(section).toContain(
      "warns when that live KillMode kills its cgroup and `cgroup.procs` lists any process besides the unit's main one",
    );
    expect(section).toContain("`llamactl update` refuses until they are gone");
  });

  test("D3: documents which KillMode values kill the cgroup and how processes are counted", () => {
    const section = managersSection();
    expect(section).toContain("any KillMode other than `process` or `none` counts as killing");
    expect(section).toContain("with no main pid every listed process counts");
  });

  test("D4: documents the quiet cases and when the check runs", () => {
    const section = managersSection();
    expect(section).toContain(
      "It stays quiet when `systemctl --user show` fails, the unit is not loaded, its `ControlGroup` is empty, systemd reports no KillMode, or `cgroup.procs` cannot be read",
    );
    expect(section).toContain(
      "it runs only on Linux and only when the agent unit file or a drop-in is installed in that directory",
    );
  });

  test("D5: documents the re-apply fix limitation and point-in-time snapshot confirmation", () => {
    const section = managersSection();
    expect(section).toContain(
      "an unchanged re-apply adopts the running engine and does not move it",
    );
    expect(section).toContain("re-run `llamactl doctor` to confirm before acting");
  });
});

describe("checkAgentUnitCgroup source tie-in", () => {
  test("T1: the warning fix matches the documented live agent cgroup guidance", () => {
    const unitDir = freshUnitDir();
    writeAgentUnit(unitDir);

    const results = checkAgentUnitCgroup({
      platform: "linux",
      unitDir,
      agentUnitCgroup: () => ({
        killMode: "mixed",
        mainPid: 10,
        cgroup: "/user.slice/a/llamactl-agent.service",
        procs: [10, 11],
      }),
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain("besides its main process");
    expect(results[0]?.fix).toContain(
      "an unchanged re-apply adopts the running engine and does not move it",
    );
    expect(managersSection()).toContain(
      "an unchanged re-apply adopts the running engine and does not move it",
    );

    const quiet = checkAgentUnitCgroup({
      platform: "linux",
      unitDir,
      agentUnitCgroup: () => ({
        killMode: null,
        mainPid: 10,
        cgroup: "/user.slice/a/llamactl-agent.service",
        procs: [10, 11],
      }),
    });

    expect(quiet).toEqual([]);
    expect(managersSection()).toContain("systemd reports no KillMode");
  });
});
