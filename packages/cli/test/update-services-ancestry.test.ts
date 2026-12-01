// Two lookups `llamactl update` makes before it stops or restarts a unit: how
// far the `ps` parent-pid walk goes (launchd has no cgroups to read, so the
// walk is what finds the agent unit from a terminal), and which command lines
// count as "this checkout". Both decide whether the updater touches a service,
// so their bounds are pinned here.
import { describe, expect, test } from "bun:test";

import type { ExecFn, ExecResult } from "../src/commands/update/deps.js";

import {
  ancestorPids,
  checkServiceMatch,
  cliEntry,
  runsCheckout,
  type ServiceInfo,
} from "../src/commands/update/services.js";

const ok = (stdout: string): Promise<ExecResult> =>
  Promise.resolve({ code: 0, stdout, stderr: "" });

const failed = (stderr: string): Promise<ExecResult> =>
  Promise.resolve({ code: 1, stdout: "", stderr });

function unit(over: Partial<ServiceInfo> = {}): ServiceInfo {
  return {
    role: "controller",
    name: "llamactl-controller.service",
    explicit: false,
    loaded: true,
    active: true,
    pid: 4242,
    argv: ["/opt/bun/bin/bun", "/srv/llamactl/packages/cli/src/bin.ts", "controller", "serve"],
    cgroup: null,
    cgroupProcs: null,
    killMode: "process",
    env: {},
    stdoutPath: null,
    journal: false,
    plistPath: null,
    ...over,
  };
}

/** A `ps -o ppid= -p <pid>` fake answering from `parents`; pids it does not know fail the way ps does. */
function psTable(parents: ReadonlyMap<number, number>): { exec: ExecFn; calls: string[][] } {
  const calls: string[][] = [];
  const exec: ExecFn = (argv) => {
    const asked = [...argv];
    calls.push(asked);
    const parent = parents.get(Number.parseInt(asked.at(-1) ?? "", 10));
    // ps pads the value, so the parse has to tolerate the padding.
    return parent === undefined ? failed("ps: unknown process id") : ok(` ${String(parent)}\n`);
  };
  return { exec, calls };
}

/** Consecutive-parent chain 1000 -> 1001 -> 1002 ... that never reaches init. */
function longChain(): ReadonlyMap<number, number> {
  const pids = [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009];
  return new Map(pids.slice(0, -1).map((p, i) => [p, pids[i + 1] ?? 1]));
}

describe("ancestorPids", () => {
  test("walks parent pids nearest first and stops at init", async () => {
    const { exec, calls } = psTable(
      new Map([
        [500, 501],
        [501, 502],
        [502, 1],
      ]),
    );
    expect(await ancestorPids(exec, 500)).toEqual([501, 502]);
    expect(calls[0]).toEqual(["ps", "-o", "ppid=", "-p", "500"]);
    expect(calls.map((c) => c.at(-1))).toEqual(["500", "501", "502"]);
  });

  test("init is never a candidate service: a ppid of 1 or 0 ends the walk", async () => {
    expect(await ancestorPids(psTable(new Map([[700, 1]])).exec, 700)).toEqual([]);
    expect(await ancestorPids(psTable(new Map([[710, 0]])).exec, 710)).toEqual([]);
  });

  test("a ps lookup that fails ends the walk with what it found", async () => {
    const { exec, calls } = psTable(new Map([[900, 901]]));
    expect(await ancestorPids(exec, 900)).toEqual([901]);
    expect(calls.map((c) => c.at(-1))).toEqual(["900", "901"]);
  });

  test("a failing ps lookup ends the walk even when it prints a number", async () => {
    // The exit code alone has to stop the walk: this answer would parse as a parent.
    const calls: string[][] = [];
    const exec: ExecFn = (argv) => {
      const asked = [...argv];
      calls.push(asked);
      if (asked.at(-1) === "900") return ok(" 901\n");
      return Promise.resolve({ code: 1, stdout: " 902\n", stderr: "ps: lookup failed" });
    };
    expect(await ancestorPids(exec, 900)).toEqual([901]);
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.at(-1))).toEqual(["900", "901"]);
  });

  test("a ps answer that is not a number ends the walk", async () => {
    const answers = [" 801\n", "ps: process listing unavailable\n"];
    const calls: string[][] = [];
    const exec: ExecFn = (argv) => {
      const asked = [...argv];
      calls.push(asked);
      const answer = answers[calls.length - 1];
      return answer === undefined ? failed("ps: unknown process id") : ok(answer);
    };
    expect(await ancestorPids(exec, 800)).toEqual([801]);
    expect(calls).toHaveLength(2);
  });

  test("the walk is bounded by max and keeps the nearest ancestors", async () => {
    const { exec, calls } = psTable(longChain());
    expect(await ancestorPids(exec, 1000, 3)).toEqual([1001, 1002, 1003]);
    expect(calls.map((c) => c.at(-1))).toEqual(["1000", "1001", "1002"]);
  });

  test("the default bound caps a pid cycle at 64 parents", async () => {
    const { exec, calls } = psTable(
      new Map([
        [2, 3],
        [3, 2],
      ]),
    );
    const ancestors = await ancestorPids(exec, 2);
    expect(ancestors.slice(0, 4)).toEqual([3, 2, 3, 2]);
    expect(ancestors).toHaveLength(64);
    expect(calls).toHaveLength(64);
  });
});

describe("checkout path matching", () => {
  test("cliEntry is the checkout's packages/cli/src/bin.ts", () => {
    expect(cliEntry("/srv/llamactl")).toBe("/srv/llamactl/packages/cli/src/bin.ts");
    expect(cliEntry("/srv/llamactl/")).toBe("/srv/llamactl/packages/cli/src/bin.ts");
    expect(cliEntry("/srv/llamactl/nested/../")).toBe("/srv/llamactl/packages/cli/src/bin.ts");
  });

  test("an absolute argv path in non-normal form is still this checkout", () => {
    for (const path of [
      "/srv/llamactl/./packages/cli/src/bin.ts",
      "/srv/llamactl/packages/cli/src/../src/bin.ts",
      "/srv/llamactl//packages//cli/src/bin.ts",
      "/srv/llamactl/./packages/cli/./src/bin.ts",
      "/srv/other/../llamactl/packages/cli/src/bin.ts",
    ]) {
      expect(
        runsCheckout(
          unit({ argv: ["/opt/bun/bin/bun", path, "controller", "serve"] }),
          "/srv/llamactl",
        ),
      ).toBe(true);
    }
    // The repo side gets the same treatment: it may arrive with `..` in it.
    expect(runsCheckout(unit(), "/srv/other/../llamactl/")).toBe(true);
    expect(
      checkServiceMatch(
        unit({
          argv: [
            "/opt/bun/bin/bun",
            "/srv/llamactl/./packages/cli/src/bin.ts",
            "controller",
            "serve",
          ],
        }),
        "/srv/llamactl",
      ),
    ).toEqual({ problems: [], warnings: [] });
  });

  test("a relative argv path is never this checkout", () => {
    const argv = ["/opt/bun/bin/bun", "packages/cli/src/bin.ts", "controller", "serve"];
    // Both sides resolve against the same cwd, so this stays false wherever the
    // tests run: a unit's ExecStart must name an absolute path, since a unit's
    // cwd is not the checkout.
    expect(runsCheckout(unit({ argv }), ".")).toBe(false);
    expect(runsCheckout(unit({ argv }), "")).toBe(false);
    const match = checkServiceMatch(unit({ argv }), ".");
    expect(match.problems).toHaveLength(1);
    expect(match.problems[0]).toContain("does not run 'controller serve' from");
    expect(match.warnings).toEqual([]);
  });

  test("another checkout and a near-miss path are not this checkout", () => {
    for (const path of [
      "/srv/other/packages/cli/src/bin.ts",
      "/srv/llamactl-x/packages/cli/src/bin.ts",
      "/srv/llamactl/packages/cli/src/bin.ts.bak",
      "/srv/llamactl/packages/cli/src/bin.tsx",
      "/srv/llamactl/packages/cli/src/bin.ts/helper",
      "/opt/bun/bin/bun",
    ]) {
      expect(
        runsCheckout(
          unit({ argv: ["/opt/bun/bin/bun", path, "controller", "serve"] }),
          "/srv/llamactl",
        ),
      ).toBe(false);
    }
    // A wrapper script that does not mention bin.ts at all.
    expect(
      runsCheckout(
        unit({ argv: ["/usr/local/bin/llamactl", "controller", "serve"] }),
        "/srv/llamactl",
      ),
    ).toBe(false);
    // The entry may sit anywhere in the command line, e.g. behind `env bun`.
    expect(
      runsCheckout(
        unit({
          role: "agent",
          name: "llamactl-agent.service",
          argv: ["/usr/bin/env", "bun", cliEntry("/srv/llamactl"), "agent", "serve"],
        }),
        "/srv/llamactl",
      ),
    ).toBe(true);
  });

  test("this checkout plus '<role> serve' is what a default-named unit must prove", () => {
    const entry = cliEntry("/srv/llamactl");
    expect(
      checkServiceMatch(
        unit({ argv: ["/opt/bun/bin/bun", entry, "controller", "serve"] }),
        "/srv/llamactl",
      ),
    ).toEqual({ problems: [], warnings: [] });
    expect(
      checkServiceMatch(
        unit({
          role: "agent",
          name: "llamactl-agent.service",
          argv: ["/opt/bun/bin/bun", entry, "agent", "serve"],
        }),
        "/srv/llamactl",
      ),
    ).toEqual({ problems: [], warnings: [] });
    // The checkout matches but the verb does not.
    expect(
      checkServiceMatch(unit({ argv: ["/opt/bun/bin/bun", entry] }), "/srv/llamactl").problems,
    ).toHaveLength(1);
    expect(
      checkServiceMatch(
        unit({ argv: ["/opt/bun/bin/bun", entry, "controller", "status"] }),
        "/srv/llamactl",
      ).problems[0],
    ).toContain("does not run 'controller serve'");
    // The verb matches but the unit belongs to the other role.
    const mismatchedRole = unit({ argv: ["/opt/bun/bin/bun", entry, "agent", "serve"] });
    expect(runsCheckout(mismatchedRole, "/srv/llamactl")).toBe(true);
    expect(checkServiceMatch(mismatchedRole, "/srv/llamactl").problems[0]).toContain(
      "does not run 'controller serve'",
    );
    // An explicitly named unit that does not show this checkout warns instead of refusing.
    const explicit = checkServiceMatch(
      unit({ explicit: true, argv: ["/opt/bun/bin/bun", entry, "controller", "serve"] }),
      "/other/checkout",
    );
    expect(explicit.problems).toEqual([]);
    expect(explicit.warnings[0]).toContain("trusting it because it was named explicitly");
  });
});
