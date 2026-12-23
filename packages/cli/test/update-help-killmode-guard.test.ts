// `llamactl update --help` documents the KillMode guard (#806): what --apply
// and --rollback refuse, the stop-time re-check, and the engine-scope and
// controller warnings that advise without refusing.
import { describe, expect, test } from "bun:test";

import { runUpdate } from "../src/commands/update/index.js";
import { fakeDeps, makeWorld } from "./update-fakes.js";

async function helpText(args: string[]): Promise<{
  code: number;
  text: string;
  stdout: string;
  stderr: string;
  calls: string[][];
}> {
  const w = makeWorld();
  const { deps, out } = fakeDeps(w);
  const code = await runUpdate(args, deps);
  return {
    code,
    stdout: out.stdout.replaceAll(/\s+/g, " "),
    stderr: out.stderr.replaceAll(/\s+/g, " "),
    text: (out.stdout + out.stderr).replaceAll(/\s+/g, " "),
    calls: w.calls,
  };
}

describe("llamactl update --help KillMode guard", () => {
  test("H1: help exits 0, names the KillMode guard section, and runs nothing", async () => {
    const help = await helpText(["--help"]);
    expect(help.code).toBe(0);
    expect(help.text).toContain("KillMode guard (systemd units):");
    expect(help.calls).toEqual([]);
  });

  test("H2: help describes the mixed/control-group and missing-KillMode refusals", async () => {
    const { text } = await helpText(["--help"]);
    expect(text).toContain(
      "a loaded unit with KillMode=mixed or KillMode=control-group whose cgroup.procs lists any process besides its main one",
    );
    expect(text).toContain("a loaded unit for which systemd reports no KillMode");
  });

  test("H3: help describes the pre-stop/pre-restart re-check", async () => {
    const { text } = await helpText(["--help"]);
    expect(text).toContain("checked again right before each stop or restart");
    expect(text).toContain(
      "a unit that was loaded at preflight can no longer be read from systemd",
    );
  });

  test("H4: help describes the agent-unit engine-scope warning and its two sources", async () => {
    const { text } = await helpText(["--help"]);
    expect(text).toContain("the agent unit has KillMode=mixed or KillMode=control-group");
    expect(text).toContain("sets LLAMACTL_ENGINE_SCOPE=off");
    expect(text).toContain(
      "the systemd user manager environment (systemctl --user show-environment) sets it",
    );
  });

  test("H5: help describes the controller-unit warning", async () => {
    const { text } = await helpText(["--help"]);
    expect(text).toContain(
      "the controller unit has KillMode=mixed or KillMode=control-group (not with --agent-only)",
    );
    expect(text).toContain("never launches model hosts in their own systemd scopes");
  });

  test("H6: help describes warnings that do not refuse and the KillMode=process fix", async () => {
    const { text } = await helpText(["--help"]);
    expect(text).toContain("Every mode also warns, without refusing, when:");
    expect(text).toContain(
      "The fix is KillMode=process on the unit. launchd jobs have no KillMode.",
    );
  });

  test("H7: a usage error carries the section on stderr only", async () => {
    const help = await helpText(["--nope"]);
    expect(help.code).toBe(2);
    expect(help.stderr).toContain("KillMode guard (systemd units):");
    expect(help.stdout).toBe("");
  });
});
