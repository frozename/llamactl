import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSystemdUnit } from "../src/commands/agent-install/systemd-template.js";
import { runDoctor } from "../src/commands/doctor.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

/**
 * `llamactl doctor [units]` — the #806 KillMode contract. A controller
 * left at systemd's control-group default can have its model-host
 * children killed when the controller restarts; only KillMode=process
 * is safe until every engine is launched in its own systemd scope.
 * Fixtures are plain files in a temp unit dir injected via
 * DoctorDeps.units — no systemd, no real home dir, no sleeps.
 */

const BASE = `[Unit]
Description=llamactl controller

[Service]
Type=simple
ExecStart=/opt/llamactl/bin/llamactl controller serve
Restart=always
KillMode=process
OOMScoreAdjust=100

[Install]
WantedBy=default.target
`;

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

describe("doctor [units] KillMode probe (#806)", () => {
  let unitDir: string;

  beforeEach(() => {
    unitDir = mkdtempSync(join(tmpdir(), "doctor-unit-killmode-"));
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

  test("R1: warns when the controller unit sets KillMode=mixed", async () => {
    writeUnit("llamactl-controller.service", BASE.replace("KillMode=process", "KillMode=mixed"));

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(1);
    expect(out).toContain(
      "llamactl-controller.service KillMode=mixed (llamactl-controller.service)",
    );
    expect(out).toContain("never launches model hosts in their own systemd scopes");
    expect(out).toContain("KillMode=process");
    expect(out).toContain("daemon-reload");
  });

  test("R2: warns when the controller unit sets no KillMode", async () => {
    writeUnit("llamactl-controller.service", BASE.replace("KillMode=process\n", ""));

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(1);
    expect(out).toContain("llamactl-controller.service sets no KillMode");
    expect(out).toContain("control-group");
  });

  test("R3: the lexically last drop-in wins and names its source file", async () => {
    writeUnit("llamactl-controller.service", BASE);
    writeDropIn("llamactl-controller.service", "10-a.conf", "[Service]\nKillMode=process\n");
    writeDropIn("llamactl-controller.service", "20-b.conf", "[Service]\nKillMode=control-group\n");

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(1);
    expect(out).toContain(
      "llamactl-controller.service KillMode=control-group (llamactl-controller.service.d/20-b.conf)",
    );
  });

  test("R4: an empty drop-in assignment resets KillMode", async () => {
    writeUnit("llamactl-controller.service", BASE);
    writeDropIn("llamactl-controller.service", "10-reset.conf", "[Service]\nKillMode=\n");

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(1);
    expect(out).toContain("llamactl-controller.service sets no KillMode");
  });

  test("R5: accepts KillMode=process on the controller unit", async () => {
    writeUnit("llamactl-controller.service", BASE);

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expect(out).toContain(
      "✓ llamactl-controller.service KillMode=process (llamactl-controller.service)",
    );
  });

  test("R6: --help documents the KillMode requirement", async () => {
    const { result, out } = await captureStdout(() => runDoctor(["--help"]));

    expect(result).toBe(0);
    expect(out).toContain("KillMode=process");
    expect(out).toContain("#806");
  });

  test("R7: an unparseable drop-in value is ignored like systemd ignores it", async () => {
    writeUnit("llamactl-controller.service", BASE);
    writeDropIn("llamactl-controller.service", "10-bogus.conf", "[Service]\nKillMode=bogus\n");

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expect(out).toContain(
      "✓ llamactl-controller.service KillMode=process (llamactl-controller.service)",
    );
  });

  test("G1: a process drop-in overrides mixed in the main unit", async () => {
    writeUnit("llamactl-controller.service", BASE.replace("KillMode=process", "KillMode=mixed"));
    writeDropIn("llamactl-controller.service", "10-fix.conf", "[Service]\nKillMode=process\n");

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expect(out).not.toMatch(/⚠[^\n]*KillMode=mixed/);
  });

  test("G2: the agent unit's explicit mixed opt-in is not flagged", async () => {
    writeUnit(
      "llamactl-agent.service",
      buildSystemdUnit({
        scope: "user",
        execPath: "/opt/llamactl/bin/llamactl",
        args: ["agent", "serve"],
        env: {},
        envFiles: [],
        killMode: "mixed",
      }),
    );

    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expect(out).not.toContain("llamactl-agent.service KillMode");
  });

  test("G3: comments, prefix-matching keys, and other sections do not count", async () => {
    const decoys = BASE.replace(
      "KillMode=process\n",
      "KillMode=process\n# KillMode=mixed\n;KillMode=mixed\nKillModeX=mixed\n",
    ).replace("WantedBy=default.target\n", "WantedBy=default.target\nKillMode=mixed\n");
    writeUnit("llamactl-controller.service", decoys);

    const { result } = await runWithUnits([]);

    expect(result).toBe(0);
  });

  test("G4: --skip=units and non-Linux hosts suppress the probe", async () => {
    writeUnit("llamactl-controller.service", BASE.replace("KillMode=process", "KillMode=mixed"));

    const skipped = await runWithUnits(["--skip=units"]);
    expect(skipped.result).toBe(0);
    expect(skipped.out).not.toContain("KillMode");

    const darwin = await runWithUnits([], "darwin");
    expect(darwin.result).toBe(0);
    expect(darwin.out).not.toContain("KillMode");
  });

  test("G5: no installed controller unit stays quiet", async () => {
    const { result, out } = await runWithUnits([]);

    expect(result).toBe(0);
    expect(out).not.toContain("KillMode");
  });
});
