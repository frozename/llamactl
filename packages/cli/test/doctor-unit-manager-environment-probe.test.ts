// Part of #806: the production systemd user manager environment probe behind doctor [units]
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultUnitDir,
  defaultUnitProbeOptions,
  readManagerEnvironment,
} from "../src/commands/doctor-units.js";
import { runDoctor } from "../src/commands/doctor.js";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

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

describe("readManagerEnvironment with a fake systemctl on PATH (#806)", () => {
  let binDir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    binDir = mkdtempSync(join(tmpdir(), "doctor-manager-env-bin-"));
    savedPath = process.env["PATH"];
  });

  afterEach(() => {
    if (savedPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = savedPath;
    }
    rmSync(binDir, { force: true, recursive: true });
  });

  function installSystemctl(script: string): void {
    const path = join(binDir, "systemctl");
    writeFileSync(path, `#!/bin/sh\n${script}\n`);
    chmodSync(path, 0o755);
    process.env["PATH"] = `${binDir}:${savedPath ?? ""}`;
  }

  test("exit 0 returns the KEY=value stdout of systemctl --user show-environment", () => {
    installSystemctl(
      [
        'if [ "$1" != "--user" ] || [ "$2" != "show-environment" ]; then exit 3; fi',
        "printf 'HOME=/home/agent\\nLLAMACTL_ENGINE_SCOPE=off\\n'",
        "exit 0",
      ].join("\n"),
    );

    expect(readManagerEnvironment()).toBe("HOME=/home/agent\nLLAMACTL_ENGINE_SCOPE=off\n");
  });

  test("a nonzero exit returns null even when stdout carries KEY=value lines", () => {
    installSystemctl("printf 'LLAMACTL_ENGINE_SCOPE=off\\n'\nexit 1");

    expect(readManagerEnvironment()).toBeNull();
  });

  test("a missing systemctl binary returns null instead of throwing", () => {
    process.env["PATH"] = binDir;

    expect(readManagerEnvironment()).toBeNull();
  });
});

describe("defaultUnitProbeOptions wires the production probe (#806)", () => {
  test("reads the systemd user manager environment through readManagerEnvironment", () => {
    const opts = defaultUnitProbeOptions("linux", { XDG_CONFIG_HOME: "/cfg" });

    expect(opts.platform).toBe("linux");
    expect(opts.unitDir).toBe(defaultUnitDir({ XDG_CONFIG_HOME: "/cfg" }));
    expect(opts.managerEnvironment).toBe(readManagerEnvironment);
  });
});

describe("doctor --help documents the manager environment read (#806)", () => {
  test("the [units] entry says the systemd user manager environment is read", async () => {
    const { result, out } = await captureStdout(() => runDoctor(["--help"]));

    expect(result).toBe(0);
    const flat = out.replaceAll(/\s+/g, " ");
    expect(flat).toContain(
      "when the unit leaves that key unset, the systemd user manager environment (systemctl --user show-environment) is read",
    );
  });
});
