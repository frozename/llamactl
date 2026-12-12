// #335 coverage: the artifacts CLI flag surface that never needs a real
// artifacts dir. Only show-path, the help/unknown paths and the fetch,
// prune and build-agent *refusals* run here, so no case can reach
// infraArtifactsFetch, git or `bun build`. The /tmp paths below are joined
// into output strings only — nothing under them is created, listed or removed.
// As a guard against a regression that lets a refusal fall through, every
// test starts with both artifacts-dir env vars pointed at a fresh scratch dir
// (so a stray prune can never reach ~/.llamactl/artifacts) and with the
// global fetch replaced by one that records the call and rejects.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, arch as nodeArch, platform as nodePlatform, tmpdir } from "node:os";
import { join } from "node:path";

import { ALLOWED_PLATFORMS, runArtifacts } from "../src/commands/artifacts.js";
import { captureProcessStreams } from "./helpers.js";

const DIR = "/tmp/llamactl-artifacts-cli-flags-dir";
const ENV_DIR = "/tmp/llamactl-artifacts-cli-flags-envdir";
const STORAGE = "/tmp/llamactl-artifacts-cli-flags-storage";
const USAGE_HEAD = "llamactl artifacts — manage pre-built llamactl-agent binaries\n";
const ALLOWED_LIST = "darwin-arm64, darwin-x64, linux-x64, linux-arm64";

const ENV_KEYS = ["LLAMACTL_ARTIFACTS_DIR", "DEV_STORAGE"] as const;
type EnvKey = (typeof ENV_KEYS)[number];

let saved = new Map<EnvKey, string | undefined>();
let scratch = "";
let fetchCalls = 0;
const realFetch = globalThis.fetch;

beforeEach(() => {
  saved = new Map();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  scratch = mkdtempSync(join(tmpdir(), "llamactl-artifacts-cli-flags-"));
  process.env["LLAMACTL_ARTIFACTS_DIR"] = scratch;
  process.env["DEV_STORAGE"] = scratch;
  fetchCalls = 0;
  globalThis.fetch = ((): Promise<never> => {
    fetchCalls += 1;
    return Promise.reject(new Error("artifacts-cli-flags.test: network is forbidden"));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of saved) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** Nothing reached the network and nothing was written to the scratch dir. */
function expectUntouched(): void {
  expect(fetchCalls).toBe(0);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- Path is a fresh mkdtemp dir created by this test.
  expect(readdirSync(scratch)).toEqual([]);
}

async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const { result, stdout, stderr } = await captureProcessStreams(() => runArtifacts(argv));
  return { code: result, out: stdout, err: stderr };
}

/**
 * A refusal must be an exit code, never an exception from a deeper layer.
 * Swallowing a throw keeps the comparison an assertion diff (code -1) for
 * any change that drops the CLI-side guard before pruneAgentArtifacts.
 */
async function runRefusal(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  return await run(argv).catch(() => ({ code: -1, out: "", err: "" }));
}

/** The served binary path shape, spelled out here rather than imported so a
 *  reordered join inside artifacts.ts is a failing assertion. */
function binaryPath(dir: string, target: string): string {
  return join(dir, "agent", target, "llamactl-agent");
}

function storageArtifactsDir(): string {
  return join(STORAGE, "artifacts");
}

/** The host platform, re-derived from node:os instead of the module's own
 *  mapping so a wrong pair inside currentPlatform() fails the assertion. */
function hostPlatform(): string | null {
  const known: Record<string, string> = {
    "darwin-arm64": "darwin-arm64",
    "darwin-x64": "darwin-x64",
    "linux-arm64": "linux-arm64",
    "linux-x64": "linux-x64",
  };
  return known[`${nodePlatform()}-${nodeArch()}`] ?? null;
}

describe("artifacts show-path output", () => {
  test("explicit --target and --dir print exactly the served binary path", async () => {
    const { code, out, err } = await run(["show-path", "--target=linux-x64", `--dir=${DIR}`]);
    expect(code).toBe(0);
    expect(out).toBe(`${binaryPath(DIR, "linux-x64")}\n`);
    expect(err).toBe("");
  });

  test("--dir wins over LLAMACTL_ARTIFACTS_DIR and DEV_STORAGE", async () => {
    process.env["LLAMACTL_ARTIFACTS_DIR"] = ENV_DIR;
    process.env["DEV_STORAGE"] = STORAGE;
    const { code, out, err } = await run(["show-path", "--target=linux-arm64", `--dir=${DIR}`]);
    expect(code).toBe(0);
    expect(out).toBe(`${binaryPath(DIR, "linux-arm64")}\n`);
    expect(err).toBe("");
  });

  test("LLAMACTL_ARTIFACTS_DIR is the default dir, and beats DEV_STORAGE", async () => {
    process.env["LLAMACTL_ARTIFACTS_DIR"] = ENV_DIR;
    process.env["DEV_STORAGE"] = STORAGE;
    const { code, out, err } = await run(["show-path", "--target=darwin-arm64"]);
    expect(code).toBe(0);
    expect(out).toBe(`${binaryPath(ENV_DIR, "darwin-arm64")}\n`);
    expect(err).toBe("");
  });

  test("LLAMACTL_ARTIFACTS_DIR is trimmed before it is used", async () => {
    process.env["LLAMACTL_ARTIFACTS_DIR"] = `  ${ENV_DIR}  `;
    process.env["DEV_STORAGE"] = STORAGE;
    const { code, out } = await run(["show-path", "--target=darwin-x64"]);
    expect(code).toBe(0);
    expect(out).toBe(`${binaryPath(ENV_DIR, "darwin-x64")}\n`);
  });

  test("DEV_STORAGE/artifacts is the default dir when no override is set", async () => {
    Reflect.deleteProperty(process.env, "LLAMACTL_ARTIFACTS_DIR");
    process.env["DEV_STORAGE"] = STORAGE;
    const { code, out, err } = await run(["show-path", "--target=linux-x64"]);
    expect(code).toBe(0);
    expect(out).toBe(`${binaryPath(storageArtifactsDir(), "linux-x64")}\n`);
    expect(err).toBe("");
  });

  test("a whitespace-only LLAMACTL_ARTIFACTS_DIR falls through to DEV_STORAGE", async () => {
    process.env["LLAMACTL_ARTIFACTS_DIR"] = "   ";
    process.env["DEV_STORAGE"] = STORAGE;
    const { code, out } = await run(["show-path", "--target=linux-arm64"]);
    expect(code).toBe(0);
    expect(out).toBe(`${binaryPath(storageArtifactsDir(), "linux-arm64")}\n`);
  });

  test("an empty DEV_STORAGE falls back to ~/.llamactl/artifacts", async () => {
    process.env["LLAMACTL_ARTIFACTS_DIR"] = "";
    process.env["DEV_STORAGE"] = "";
    const { code, out } = await run(["show-path", "--target=darwin-arm64"]);
    expect(code).toBe(0);
    expect(out).toBe(`${binaryPath(join(homedir(), ".llamactl", "artifacts"), "darwin-arm64")}\n`);
  });

  test("--target defaults to the host platform", async () => {
    process.env["LLAMACTL_ARTIFACTS_DIR"] = ENV_DIR;
    const host = hostPlatform();
    const { code, out, err } = await run(["show-path"]);
    if (host === null) {
      expect(code).toBe(1);
      expect(out).toBe("");
      expect(err).toBe(
        `artifacts show-path: could not detect current platform (${nodePlatform()}/${nodeArch()}); pass --target=<p>.\n`,
      );
      return;
    }
    const listed: string[] = [...ALLOWED_PLATFORMS];
    expect(listed).toContain(host);
    expect(code).toBe(0);
    expect(out).toBe(`${binaryPath(ENV_DIR, host)}\n`);
    expect(err).toBe("");
  });
});

describe("artifacts show-path refusals", () => {
  test("an unsupported --target is refused without the allowed list", async () => {
    const { code, out, err } = await run(["show-path", "--target=windows-arm64"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts show-path: unsupported --target windows-arm64\n");
  });

  test("a mistyped flag name is refused", async () => {
    const { code, out, err } = await run(["show-path", "--dirs=/tmp/never-created"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts show-path: unknown flag --dirs\n");
  });

  test("a bare value with no --key= is refused", async () => {
    const { code, out, err } = await run(["show-path", "linux-x64"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts show-path: unknown arg linux-x64\n");
  });

  test("a --key with no value is refused", async () => {
    const { code, out, err } = await run(["show-path", "--target"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts show-path: unknown arg --target\n");
  });

  test("a refused show-path never reports a path", async () => {
    process.env["LLAMACTL_ARTIFACTS_DIR"] = ENV_DIR;
    const { code, out } = await run(["show-path", "--target=linux-x64", "--keep=1"]);
    expect(code).toBe(1);
    expect(out).toBe("");
  });
});

describe("artifacts fetch refusals", () => {
  test("--verify-sig only takes skip, best-effort or require", async () => {
    const { code, out, err } = await run(["fetch", "--verify-sig=always", `--dir=${scratch}`]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe(
      "artifacts fetch: --verify-sig must be skip|best-effort|require (got always)\n",
    );
    expectUntouched();
  });

  test("a mistyped flag name is refused before any download", async () => {
    const { code, out, err } = await run(["fetch", "--reop=frozename/llamactl"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts fetch: unknown flag --reop\n");
    expectUntouched();
  });

  test("a bare version value is refused, not fetched", async () => {
    const { code, out, err } = await run(["fetch", "v0.4.0"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts fetch: flags must be --key=value (v0.4.0)\n");
    expectUntouched();
  });

  test("--execute belongs to prune, not fetch", async () => {
    const { code, out, err } = await run(["fetch", "--execute"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts fetch: flags must be --key=value (--execute)\n");
    expectUntouched();
  });
});

describe("artifacts prune refusals", () => {
  test("an unsupported --target lists the allowed platforms in order", async () => {
    const { code, out, err } = await runRefusal([
      "prune",
      "--target=windows-x64",
      `--dir=${scratch}`,
    ]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe(
      `artifacts prune: unsupported --target windows-x64 (allowed: ${ALLOWED_LIST})\n`,
    );
    expectUntouched();
  });

  test("the exported ALLOWED_PLATFORMS order is the order the message lists", () => {
    expect(ALLOWED_PLATFORMS.join(", ")).toBe(ALLOWED_LIST);
  });

  test("a negative --keep is refused", async () => {
    const { code, out, err } = await runRefusal(["prune", "--keep=-1", `--dir=${DIR}`]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts prune: --keep must be a non-negative integer (got -1)\n");
  });

  test("a non-numeric --keep is refused", async () => {
    const { code, out, err } = await runRefusal(["prune", "--keep=many", `--dir=${DIR}`]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts prune: --keep must be a non-negative integer (got many)\n");
  });

  test("a mistyped flag name is refused", async () => {
    const { code, out, err } = await runRefusal(["prune", "--keeep=2", `--dir=${scratch}`]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts prune: unknown flag --keeep\n");
    expectUntouched();
  });

  test("--execute takes no value", async () => {
    const { code, out, err } = await runRefusal(["prune", "--execute=yes", `--dir=${scratch}`]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts prune: unknown flag --execute\n");
    expectUntouched();
  });

  test("a bare value with no --key= is refused", async () => {
    const { code, out, err } = await runRefusal(["prune", "linux-x64", `--dir=${scratch}`]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe("artifacts prune: flags must be --key=value (linux-x64)\n");
    expectUntouched();
  });
});

describe("artifacts build-agent refusals", () => {
  test("an unsupported --target is refused before any compile", async () => {
    const { code, out, err } = await run(["build-agent", "--target=windows-x64"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(
      err.startsWith(
        `artifacts build-agent: unsupported --target windows-x64 (allowed: ${ALLOWED_LIST})`,
      ),
    ).toBe(true);
    expect(err.includes(USAGE_HEAD)).toBe(true);
  });

  test("--sign is spelled --sign=<identity>", async () => {
    const { code, out, err } = await run(["build-agent", "--sign"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err.startsWith("artifacts build-agent: flags must be --key=value (--sign)\n\n")).toBe(
      true,
    );
  });

  test("a mistyped flag name is refused", async () => {
    const { code, out, err } = await run(["build-agent", "--sig=Developer ID"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err.startsWith("artifacts build-agent: unknown flag --sig\n\n")).toBe(true);
  });
});

describe("artifacts help and unknown subcommands", () => {
  test("no subcommand prints the usage and exits 0", async () => {
    const { code, out, err } = await run([]);
    expect(code).toBe(0);
    expect(out.startsWith(USAGE_HEAD)).toBe(true);
    expect(out).toContain("llamactl artifacts show-path [--target=<platform>] [--dir=<path>]");
    expect(err).toBe("");
  });

  test("help, --help and -h print the same usage as a bare run", async () => {
    const bare = await run([]);
    for (const argv of [["help"], ["--help"], ["-h"]]) {
      const { code, out, err } = await run(argv);
      expect(code).toBe(0);
      expect(out).toBe(bare.out);
      expect(err).toBe("");
    }
  });

  test("every subcommand's --help prints the same usage", async () => {
    const bare = await run([]);
    for (const argv of [
      ["list", "--help"],
      ["fetch", "--help"],
      ["prune", "--help"],
      ["build-agent", "--help"],
      ["show-path", "--help"],
      ["fetch", "-h"],
      ["prune", "-h"],
    ]) {
      const { code, out, err } = await run(argv);
      expect(code).toBe(0);
      expect(out).toBe(bare.out);
      expect(err).toBe("");
    }
  });

  test("an unknown subcommand is refused on stderr with the usage", async () => {
    const bare = await run([]);
    const { code, out, err } = await run(["showpath"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toBe(`artifacts: unknown subcommand showpath\n\n${bare.out}`);
  });

  test("subcommand names are case sensitive", async () => {
    const bare = await run([]);
    const { code, err } = await run(["SHOW-PATH"]);
    expect(code).toBe(1);
    expect(err.startsWith("artifacts: unknown subcommand SHOW-PATH\n\n")).toBe(true);
    expect(err).toContain(bare.out.trim());
  });
});
