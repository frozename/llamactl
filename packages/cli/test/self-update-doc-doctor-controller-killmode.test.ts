// Part of #806: docs/self-update.md describes the llamactl doctor controller KillMode check
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { checkControllerKillMode } from "../src/commands/doctor-units.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../..");
const doc = readFileSync(resolve(REPO, "docs/self-update.md"), "utf8");
const unitDir = mkdtempSync(join(tmpdir(), "llamactl-doc-doctor-km-"));

afterAll(() => {
  rmSync(unitDir, { force: true, recursive: true });
});

function managersSection(): string {
  const start = doc.indexOf("## Service managers");
  const end = doc.indexOf("## Configuration");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThanOrEqual(0);
  return doc.slice(start, end).replaceAll(/\s+/g, " ");
}

describe("docs/self-update.md doctor controller KillMode check", () => {
  test("D1: names the doctor units check, the files it reads, and the unit search roots", () => {
    const section = managersSection();
    expect(section).toContain("`llamactl doctor`");
    expect(section).toContain("`units` check");
    expect(section).toContain("reads `llamactl-controller.service`");
    expect(section).toContain("its `.d/*.conf` drop-ins");
    expect(section).toContain("`$XDG_CONFIG_HOME/systemd/user`");
    expect(section).toContain("`~/.config/systemd/user`");
  });

  test("D2: documents the KillMode merge rules", () => {
    const section = managersSection();
    expect(section).toContain("the last assignment wins");
    expect(section).toContain("an empty one resets it");
    expect(section).toContain("an unknown value is ignored");
  });

  test("D3: documents the warned and passing KillMode values", () => {
    const section = managersSection();
    expect(section).toContain("warns on `KillMode=mixed` or `KillMode=control-group`");
    expect(section).toContain("when no file sets `KillMode`");
    expect(section).toContain("systemd's default `control-group`");
    expect(section).toContain("`process` and `none` pass");
  });

  test("D4: documents the printed drop-in fix", () => {
    const section = managersSection();
    expect(section).toContain("`killmode.conf` drop-in");
    expect(section).toContain("`KillMode=process`");
    expect(section).toContain("`systemctl --user daemon-reload`");
    expect(section).toContain("before the next stop or restart");
  });

  test("D5: documents the probe limits", () => {
    const section = managersSection();
    expect(section).toContain(
      "drop-ins under `/etc/systemd/user`, `user.control` and `/run` are not read",
    );
    expect(section).toContain("joins backslash line continuations the way systemd does");
    expect(section).not.toContain("backslash line continuations are not joined");
    expect(section).toContain("reports nothing on non-Linux hosts");
    expect(section).toContain("with `--skip=units`");
    expect(section).toContain("when neither the unit file nor a drop-in is installed");
  });
});

describe("checkControllerKillMode source tie-in", () => {
  test("T1: a controller unit without KillMode warns and prints the drop-in fix", () => {
    writeFileSync(join(unitDir, "llamactl-controller.service"), "[Service]\nExecStart=/bin/true\n");

    const results = checkControllerKillMode({ platform: "linux", unitDir });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.fix).toContain("killmode.conf");
    expect(results[0]?.fix).toContain("KillMode=process");
  });

  test("T2: non-Linux hosts report nothing", () => {
    expect(checkControllerKillMode({ platform: "darwin", unitDir })).toEqual([]);
  });
});
