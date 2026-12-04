// Part of #806: docs/self-update.md describes the llamactl doctor agent KillMode/engine-scope check and the LLAMACTL_ENGINE_SCOPE startup warning
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { parseServeFlags, type ServeFlags, validateServeWiring } from "../src/commands/agent.js";
import { checkAgentKillModeEngineScope } from "../src/commands/doctor-units.js";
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
  const unitDir = mkdtempSync(join(tmpdir(), "llamactl-doc-doctor-agent-km-"));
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

function parseFlags(dir: string): ServeFlags {
  const parsed = parseServeFlags([`--dir=${dir}`]);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}

function serveWarnings(dir: string, env: Record<string, string>): string[] {
  const warnings: string[] = [];
  const wiring = validateServeWiring(parseFlags(dir), {
    env,
    warn: (message) => {
      warnings.push(message);
    },
  });
  if ("error" in wiring) throw new Error(wiring.error);
  return warnings;
}

describe("docs/self-update.md doctor agent KillMode/engine-scope check", () => {
  test("D1: documents the agent unit and drop-ins read by the doctor units check", () => {
    expect(managersSection()).toContain(
      "The same `units` check reads `llamactl-agent.service` and its `.d/*.conf` drop-ins from that directory",
    );
  });

  test("D2: documents the warned and quiet agent KillMode values", () => {
    const section = managersSection();
    expect(section).toContain(
      "It warns on `KillMode=mixed`, `KillMode=control-group` and when no file sets `KillMode`",
    );
    expect(section).toContain(
      "`KillMode=process` and `KillMode=none` stay quiet whatever the scope",
    );
  });

  test("D3: documents the agent environment merge rules", () => {
    const section = managersSection();
    expect(section).toContain("an empty `Environment=` resets them");
    expect(section).toContain("a leading `-` marks an optional file");
    expect(section).toContain("an empty `EnvironmentFile=` clears the list");
    expect(section).toContain("a value from those files overrides `Environment=`");
    expect(section).toContain("A file it cannot read is skipped");
  });

  test("D4: documents the exact off spelling, source naming, fix and doctor exit", () => {
    const section = managersSection();
    expect(section).toContain("Only exactly `off` counts, as in `llamactl update`");
    expect(section).toContain("The warning names the file that set each value");
    expect(section).toContain(
      "remove `LLAMACTL_ENGINE_SCOPE=off` or add the same `killmode.conf` drop-in with `KillMode=process`",
    );
    expect(section).toContain("it makes `llamactl doctor` exit 1");
  });

  test("D5: documents the startup warning for unrecognized engine-scope values", () => {
    const section = managersSection();
    expect(section).toContain(
      "Any other value is treated as on, and the agent prints a startup warning that quotes it",
    );
    expect(section).toContain("so `OFF` or `required` is treated as on");
  });
});

describe("checkAgentKillModeEngineScope source tie-in", () => {
  test("T1: a mixed agent unit with engine scopes off warns and prints the drop-in fix", () => {
    const unitDir = freshUnitDir();
    writeAgentUnit(
      unitDir,
      "[Service]\nExecStart=/bin/true\nKillMode=mixed\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );

    const results = checkAgentKillModeEngineScope({ platform: "linux", unitDir });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.fix).toContain("killmode.conf");
    expect(results[0]?.fix).toContain("KillMode=process");
  });

  test("T2: KillMode=none with engine scopes off stays quiet", () => {
    const unitDir = freshUnitDir();
    writeAgentUnit(
      unitDir,
      "[Service]\nExecStart=/bin/true\nKillMode=none\nEnvironment=LLAMACTL_ENGINE_SCOPE=off\n",
    );

    expect(checkAgentKillModeEngineScope({ platform: "linux", unitDir })).toEqual([]);
  });

  test("T3: a scope opt-out in EnvironmentFile names that file in the warning", () => {
    const unitDir = freshUnitDir();
    const envFile = join(unitDir, "agent-engine-scope.env");
    writeFileSync(envFile, "LLAMACTL_ENGINE_SCOPE=off\n");
    writeAgentUnit(unitDir, `[Service]\nExecStart=/bin/true\nEnvironmentFile=${envFile}\n`);

    const results = checkAgentKillModeEngineScope({ platform: "linux", unitDir });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toContain(envFile);
  });

  test("T4: the engine-scope off comparison is exact and case-sensitive", () => {
    const unitDir = freshUnitDir();
    writeAgentUnit(
      unitDir,
      "[Service]\nExecStart=/bin/true\nKillMode=mixed\nEnvironment=LLAMACTL_ENGINE_SCOPE=OFF\n",
    );

    expect(checkAgentKillModeEngineScope({ platform: "linux", unitDir })).toEqual([]);
  });

  test("T5: validateServeWiring warns only for unrecognized engine-scope values", () => {
    const unitDir = freshUnitDir();
    const offWarnings = serveWarnings(unitDir, { LLAMACTL_ENGINE_SCOPE: "OFF" });
    const scopeWarnings = offWarnings.filter((warning) =>
      warning.includes("LLAMACTL_ENGINE_SCOPE"),
    );

    expect(scopeWarnings).toHaveLength(1);
    expect(scopeWarnings[0]).toContain('"OFF"');
    expect(scopeWarnings[0]).toContain("treating it as on");

    for (const value of ["require", ""]) {
      const warnings = serveWarnings(unitDir, { LLAMACTL_ENGINE_SCOPE: value });
      expect(warnings.some((warning) => warning.includes("LLAMACTL_ENGINE_SCOPE"))).toBe(false);
    }
  });
});
