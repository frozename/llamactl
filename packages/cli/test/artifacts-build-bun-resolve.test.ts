// Pins resolveBuildBun (running-Bun detection, PATH fallback, version
// trim, fail-closed null), buildBunRefusal (refusal heads and guidance)
// and codesignCommand (exact argv, #744). Part of #335.
import { describe, expect, test } from "bun:test";

import {
  buildBunRefusal,
  codesignCommand,
  MIN_BUILD_BUN_VERSION,
  resolveBuildBun,
} from "../src/commands/artifacts.js";

const FAKE_BUN = "/opt/fake/bun";

type ExecCall = [string, ...string[]];

function recorder(
  result?: string,
  error?: Error,
): {
  exec: (file: string, args: string[]) => string;
  calls: ExecCall[];
} {
  const calls: ExecCall[] = [];
  const exec = (file: string, args: string[]): string => {
    calls.push([file, ...args]);
    if (error) throw error;
    return result ?? "";
  };
  return { exec, calls };
}

function withExecPath(value: string, fn: () => void): void {
  const original = process.execPath;
  Object.defineProperty(process, "execPath", { value, configurable: true, writable: true });
  try {
    fn();
  } finally {
    Object.defineProperty(process, "execPath", {
      value: original,
      configurable: true,
      writable: true,
    });
  }
}

describe("resolveBuildBun", () => {
  test("A1: the running Bun itself is used, without probing PATH", () => {
    withExecPath("/opt/x/bun", () => {
      const { exec, calls } = recorder();
      expect(resolveBuildBun(exec)).toEqual({ path: "/opt/x/bun", version: Bun.version });
      expect(calls).toEqual([]);
    });
  });

  test("A2: the running-Bun match is case-insensitive", () => {
    withExecPath("/opt/x/BUN.EXE", () => {
      const { exec, calls } = recorder();
      expect(resolveBuildBun(exec)).toEqual({ path: "/opt/x/BUN.EXE", version: Bun.version });
      expect(calls).toEqual([]);
    });
  });

  test("A3: node falls back to `bun` on PATH with the probed version trimmed", () => {
    withExecPath("/usr/bin/node", () => {
      const { exec, calls } = recorder("1.4.3\n");
      expect(resolveBuildBun(exec)).toEqual({ path: "bun", version: "1.4.3" });
      expect(calls).toEqual([["bun", "--version"]]);
    });
  });

  test("A4: a versioned binary name is not the running Bun", () => {
    withExecPath("/opt/x/bun-1.4.3", () => {
      const { exec, calls } = recorder("1.5.0\n");
      expect(resolveBuildBun(exec)).toEqual({ path: "bun", version: "1.5.0" });
      expect(calls).toEqual([["bun", "--version"]]);
    });
  });

  test("A5: a failing probe fails closed with a null version", () => {
    withExecPath("/usr/bin/node", () => {
      const { exec, calls } = recorder(undefined, new Error("no bun on PATH"));
      expect(resolveBuildBun(exec)).toEqual({ path: "bun", version: null });
      expect(calls).toEqual([["bun", "--version"]]);
    });
  });
});

describe("buildBunRefusal", () => {
  test("B1: floor, newer release, build metadata and the floor constant itself compile", () => {
    for (const version of ["1.4.3", "1.5.0-rc.1", "1.4.3+build.7", MIN_BUILD_BUN_VERSION]) {
      expect(buildBunRefusal({ path: FAKE_BUN, version })).toBeNull();
    }
  });

  test("B2: a prerelease of the floor names the version, path and floor", () => {
    const refusal = buildBunRefusal({ path: FAKE_BUN, version: "1.4.3-canary.1" });
    expect(refusal).not.toBeNull();
    expect(
      refusal
        ?.split("\n")[0]
        ?.startsWith(
          `refusing to compile with Bun 1.4.3-canary.1 (${FAKE_BUN}): the minimum is Bun ${MIN_BUILD_BUN_VERSION}, the version CI and release-agent.yml pin`,
        ),
    ).toBe(true);
  });

  test("B3: an unparseable version refuses without the parseable head", () => {
    const refusal = buildBunRefusal({ path: FAKE_BUN, version: "v1.4.3" });
    expect(refusal).not.toBeNull();
    const first = refusal?.split("\n")[0] ?? "";
    expect(first.startsWith("refusing to compile: could not determine the version")).toBe(true);
    expect(first).toContain('"v1.4.3"');
    expect(first.endsWith(`(${FAKE_BUN}).`)).toBe(true);
    expect(refusal).not.toContain("refusing to compile with Bun");
  });

  test("B4: a null version refuses with the probe path in the head", () => {
    const refusal = buildBunRefusal({ path: "bun", version: null });
    expect(refusal).not.toBeNull();
    expect(refusal?.split("\n")[0]?.endsWith("(bun).")).toBe(true);
  });

  test("B5: every refusal carries the upgrade guidance and the bug rationale", () => {
    const refusals = [
      buildBunRefusal({ path: FAKE_BUN, version: "1.3.0" }),
      buildBunRefusal({ path: FAKE_BUN, version: "1.4.3-canary.1" }),
      buildBunRefusal({ path: FAKE_BUN, version: "v1.4.3" }),
      buildBunRefusal({ path: "bun", version: null }),
    ];
    for (const refusal of refusals) {
      expect(refusal).not.toBeNull();
      expect(refusal).toContain("bun upgrade");
      expect(refusal).toContain(
        `~/.bun/versions/${MIN_BUILD_BUN_VERSION}/bun run packages/cli/src/bin.ts artifacts build-agent`,
      );
      expect(refusal).toContain("AbortSignal.timeout");
    }
  });
});

describe("codesignCommand", () => {
  test("C: explicit identifier argv, and `-` identity lands right after --sign", () => {
    expect(codesignCommand("/tmp/llamactl-agent.partial-1-2", "Apple Development: Test")).toEqual([
      "codesign",
      "--force",
      "--sign",
      "Apple Development: Test",
      "--identifier",
      "llamactl-agent",
      "--timestamp=none",
      "/tmp/llamactl-agent.partial-1-2",
    ]);
    expect(codesignCommand("/tmp/llamactl-agent.partial-1-2", "-")).toEqual([
      "codesign",
      "--force",
      "--sign",
      "-",
      "--identifier",
      "llamactl-agent",
      "--timestamp=none",
      "/tmp/llamactl-agent.partial-1-2",
    ]);
  });
});
