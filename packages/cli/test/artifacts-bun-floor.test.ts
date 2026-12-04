import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import * as artifacts from "../src/commands/artifacts.js";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "../src/safe-fs.js";
import { captureProcessStreams } from "./helpers.js";

/**
 * `artifacts build-agent` embeds the Bun that compiles it into the agent
 * binary. Bun 1.3.14 cancels an AbortSignal.timeout timer once its last
 * abort listener is removed, so an agent compiled with it never fires the
 * llama.cpp wake readiness deadline. The build therefore refuses a
 * compiler older than the floor CI and release-agent.yml pin.
 *
 * Every case injects the compiler (`buildBun`), git (`exec`) and the
 * compile (`spawn`), so no real Bun, git or `bun build` runs and no old
 * Bun is needed on the host.
 */

interface BuildBun {
  path: string;
  version: string | null;
}

type Deps = {
  exec: (file: string, args: string[]) => string;
  spawn: (cmd: string[]) => Promise<number>;
  now: () => Date;
  buildBun: () => BuildBun;
};

type BuildResult = { ok: boolean; code: number; reason?: string; outPath: string };

// Reached through a namespace cast so the suite typechecks (and fails on
// assertions, not imports) before the floor lands.
const api = artifacts as unknown as {
  MIN_BUILD_BUN_VERSION?: string;
  checkBuildBunVersion?: (
    version: string | null,
    min?: string,
  ) => { ok: true } | { ok: false; reason: string };
  buildAgentBinary: (opts: {
    target: artifacts.Platform;
    src: string | null;
    dir: string;
    deps?: Deps;
  }) => Promise<BuildResult>;
  runBuildAgent?: (argv: string[], deps?: Partial<Deps>) => Promise<number>;
};

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUN_PATH = "/opt/fake/bun";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

interface Fake {
  deps: Deps;
  execCalls: string[][];
  spawnCalls: string[][];
}

function fakeDeps(version: string | null): Fake {
  const execCalls: string[][] = [];
  const spawnCalls: string[][] = [];
  return {
    execCalls,
    spawnCalls,
    deps: {
      exec: (file, args): string => {
        execCalls.push([file, ...args]);
        if (args.includes("rev-parse")) return `${COMMIT}\n`;
        return "";
      },
      spawn: (cmd): Promise<number> => {
        spawnCalls.push(cmd);
        const outfile = cmd[cmd.indexOf("--outfile") + 1];
        if (typeof outfile === "string") {
          mkdirSync(dirname(outfile), { recursive: true });
          writeFileSync(outfile, "compiled-bytes");
        }
        return Promise.resolve(0);
      },
      now: () => new Date("2026-12-02T00:00:00.000Z"),
      buildBun: () => ({ path: BUN_PATH, version }),
    },
  };
}

let tmp = "";
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-bun-floor-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function src(): string {
  return join(tmp, "src", "packages", "cli", "src", "bin.ts");
}

describe("build-agent Bun floor", () => {
  test("the floor is 1.4.3 and in sync with the CI and release bun-version pins", () => {
    expect(api.MIN_BUILD_BUN_VERSION).toBe("1.4.3");
    for (const wf of ["check.yml", "release-agent.yml"]) {
      const text = readFileSync(join(REPO_ROOT, ".github", "workflows", wf), "utf8");
      const pins = [...text.matchAll(/bun-version:\s*["']?([^\s"']+)/g)].map((m) => m[1]);
      expect(pins.length).toBeGreaterThan(0);
      for (const pin of pins) expect(pin).toBe(api.MIN_BUILD_BUN_VERSION);
    }
  });

  test("docs/releases.md states the floor", () => {
    const doc = readFileSync(join(REPO_ROOT, "docs", "releases.md"), "utf8");
    expect(doc).toContain(`Bun ${String(api.MIN_BUILD_BUN_VERSION)} or newer`);
  });

  test.each([
    ["1.3.14", false],
    ["1.4.2", false],
    ["0.9.99", false],
    ["1.4.3", true],
    ["1.4.4", true],
    ["1.5.0", true],
    ["2.0.0", true],
    ["1.4.10", true],
    // A prerelease of the floor itself sorts below the release (semver).
    ["1.4.3-canary.1", false],
    // A prerelease of a later version is past the floor; build metadata is ignored.
    ["1.4.4-canary.20261201+abc1234", true],
    ["1.4.3+abc1234", true],
    // Unparseable or unknown versions fail closed.
    ["", false],
    ["garbage", false],
    ["v1.4.3", false],
    ["1.4", false],
    [null, false],
  ] as const)("checkBuildBunVersion(%p) ok=%p", (version, ok) => {
    expect(typeof api.checkBuildBunVersion).toBe("function");
    const verdict = api.checkBuildBunVersion!(version, "1.4.3");
    expect(verdict.ok).toBe(ok);
    if (!verdict.ok) {
      expect(verdict.reason).toContain("1.4.3");
      if (version) expect(verdict.reason).toContain(version);
    }
  });

  test("buildAgentBinary refuses Bun 1.3.14 before probing git or compiling", async () => {
    const fake = fakeDeps("1.3.14");
    const result = await api.buildAgentBinary({
      target: "linux-x64",
      src: src(),
      dir: tmp,
      deps: fake.deps,
    });
    expect(result.ok).toBe(false);
    expect(result.code).not.toBe(0);
    expect(result.reason).toContain("Bun 1.3.14");
    expect(result.reason).toContain("1.4.3");
    expect(fake.spawnCalls).toEqual([]);
    expect(fake.execCalls).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test.each(["1.4.3", "1.5.0"])(
    "buildAgentBinary compiles with the resolved Bun %s",
    async (version) => {
      const fake = fakeDeps(version);
      const result = await api.buildAgentBinary({
        target: "linux-x64",
        src: src(),
        dir: tmp,
        deps: fake.deps,
      });
      expect(result.reason).toBeUndefined();
      expect(result.ok).toBe(true);
      expect(fake.spawnCalls).toHaveLength(1);
      // The compile runs the very Bun whose version was checked, not
      // whatever `bun` happens to be first on PATH.
      expect(fake.spawnCalls[0]![0]).toBe(BUN_PATH);
      expect(fake.spawnCalls[0]!.slice(1, 3)).toEqual(["build", "--compile"]);
    },
  );

  test("the CLI exits non-zero on Bun 1.3.14 with a message naming both versions and the remedy", async () => {
    expect(typeof api.runBuildAgent).toBe("function");
    const fake = fakeDeps("1.3.14");
    const { result: code, stderr: err } = await captureProcessStreams(() =>
      api.runBuildAgent!([`--src=${src()}`, `--dir=${tmp}`, "--target=linux-x64"], fake.deps),
    );
    expect(code).toBe(1);
    expect(err).toContain("artifacts build-agent: refusing to compile with Bun 1.3.14");
    expect(err).toContain(BUN_PATH);
    expect(err).toContain("minimum is Bun 1.4.3");
    expect(err).toContain("bun upgrade");
    expect(err).not.toContain("bun build --compile --target");
    expect(fake.spawnCalls).toEqual([]);
    expect(fake.execCalls).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test("the CLI refuses an undeterminable Bun version", async () => {
    const fake = fakeDeps(null);
    const { result: code, stderr } = await captureProcessStreams(() =>
      api.runBuildAgent!([`--src=${src()}`, `--dir=${tmp}`], fake.deps),
    );
    expect(code).toBe(1);
    expect(stderr).toContain("could not determine the version");
    expect(fake.spawnCalls).toEqual([]);
  });
});
