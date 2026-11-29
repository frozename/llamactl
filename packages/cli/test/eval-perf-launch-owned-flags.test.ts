// Part of #521: eval perf --launch refuses a non-http --url and launch flags that override the model source or the plain-HTTP listener
// The --flags scan is token-wise by design: a value spelled like an owned flag (e.g. --alias --port) is refused too.

import type { ModelSpec } from "@llamactl/eval";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateLaunch, type ValidateLaunchInput } from "../src/commands/eval-perf-launch.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const DEFAULT_URL = "http://127.0.0.1:18080";
const SCHEME_ERROR =
  "--launch needs an http:// --url (got SCHEME); the eval matrix lifecycle starts and probes llama-server over plain HTTP";
const PID_REFUSAL =
  "--pid cannot be combined with --launch; the launched engine's PID is not known before the suite starts";
const OWNED_FLAG_NAMES = [
  "-m",
  "--model",
  "-mu",
  "--model-url",
  "-hf",
  "-hfr",
  "--hf-repo",
  "-dr",
  "--docker-repo",
  "--host",
  "--port",
  "--api-prefix",
  "--ssl-key-file",
  "--ssl-cert-file",
];
const LONG_OWNED_FLAG_NAMES = OWNED_FLAG_NAMES.filter((name) => name.startsWith("--"));

let tmpDir = "";
let binaryPath = "";
let ggufPath = "";

function schemeError(scheme: string): string {
  return SCHEME_ERROR.replace("SCHEME", scheme);
}

function ownedFlagError(name: string): string {
  return `--flags cannot carry ${name} with --launch; the launched llama-server takes its model from --gguf and its plain-HTTP listen address from --url`;
}

function baseValues(): Record<string, string> {
  return { "--binary": binaryPath, "--gguf": ggufPath };
}

function inputFor(url = DEFAULT_URL, flags: readonly string[] | null = null): ValidateLaunchInput {
  return {
    engine: "llamacpp",
    hostname: new URL(url).hostname,
    url,
    flags,
    model: "m",
  };
}

function specFor(values: Record<string, string>, input: ValidateLaunchInput): ModelSpec {
  const result = validateLaunch(values, input);
  expect("spec" in result).toBe(true);
  if (!("spec" in result)) throw new Error("expected validateLaunch to return a spec");
  return result.spec;
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "llamactl-eval-perf-launch-"));
  binaryPath = join(tmpDir, "llama-server");
  ggufPath = join(tmpDir, "m.gguf");
  writeFileSync(binaryPath, "");
  writeFileSync(ggufPath, "");
});

afterEach(() => {
  if (tmpDir !== "") rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = "";
});

describe("eval perf --launch owned flags and listener scheme", () => {
  test("refuses an https --url (kills: no scheme check)", () => {
    expect(validateLaunch(baseValues(), inputFor("https://127.0.0.1:18443"))).toEqual({
      error: schemeError("https:"),
    });
  });

  test("refuses a non-http --url scheme beyond https (kills: a check that rejects only https:)", () => {
    expect(validateLaunch(baseValues(), inputFor("ftp://127.0.0.1:2121"))).toEqual({
      error: schemeError("ftp:"),
    });
  });

  test.each(OWNED_FLAG_NAMES)(
    "refuses separate-form %s (kills: a missing name in the list; separate-form-only matching; inline-form-only matching)",
    (name) => {
      const flags = ["-ngl", "99", name, "x"];
      expect(validateLaunch(baseValues(), inputFor(DEFAULT_URL, flags))).toEqual({
        error: ownedFlagError(name),
      });
    },
  );

  test.each(LONG_OWNED_FLAG_NAMES)(
    "refuses inline-form %s (kills: a missing name in the list; separate-form-only matching; inline-form-only matching)",
    (name) => {
      const flags = ["-ngl", "99", `${name}=x`];
      expect(validateLaunch(baseValues(), inputFor(DEFAULT_URL, flags))).toEqual({
        error: ownedFlagError(name),
      });
    },
  );

  test("normalises underscores in a separate-form owned flag (kills: no underscore normalisation)", () => {
    const flags = ["--hf_repo", "org/x"];
    expect(validateLaunch(baseValues(), inputFor(DEFAULT_URL, flags))).toEqual({
      error: ownedFlagError("--hf-repo"),
    });
  });

  test("normalises underscores in an inline-form owned flag (kills: no underscore normalisation)", () => {
    const flags = ["--model_url=http://h/m.gguf"];
    expect(validateLaunch(baseValues(), inputFor(DEFAULT_URL, flags))).toEqual({
      error: ownedFlagError("--model-url"),
    });
  });

  test("reports the first owned flag offender (kills: reporting the last match or a fixed name)", () => {
    const flags = ["--port", "9000", "-m", "/o.gguf"];
    expect(validateLaunch(baseValues(), inputFor(DEFAULT_URL, flags))).toEqual({
      error: ownedFlagError("--port"),
    });
  });

  test("refuses an owned flag in another flag's value position (kills: skipping values in the scan)", () => {
    const flags = ["--alias", "--port"];
    expect(validateLaunch(baseValues(), inputFor(DEFAULT_URL, flags))).toEqual({
      error: ownedFlagError("--port"),
    });
  });

  test("guard: leaves non-owned launch flags in extra_args", () => {
    const flags = [
      "-ngl",
      "99",
      "--ctx-size",
      "4096",
      "--alias",
      "m",
      "--model-draft",
      "/d.gguf",
      "-md",
      "/d.gguf",
      "--hostname-ignored",
      "--ssl-ciphers",
      "x",
    ];
    const spec = specFor(baseValues(), inputFor(DEFAULT_URL, flags));
    expect(spec.extra_args).toEqual(flags);
    expect(spec.port).toBe(18080);
  });

  test("guard: keeps localhost as the spec host", () => {
    const spec = specFor(baseValues(), inputFor("http://localhost:18080"));
    expect(spec.host).toBe("localhost");
  });

  test("guard: accepts --alias as an unowned flag", () => {
    const flags = ["--alias", "m"];
    const spec = specFor(baseValues(), inputFor(DEFAULT_URL, flags));
    expect(spec.extra_args).toEqual(flags);
  });

  test("guard: keeps the existing --pid refusal ahead of the owned-flags scan", () => {
    const values = baseValues();
    values["--pid"] = "42";
    expect(validateLaunch(values, inputFor(DEFAULT_URL, ["--port", "1"]))).toEqual({
      error: PID_REFUSAL,
    });
  });

  test("guard: checks the scheme before requiring an explicit port (kills: scheme check placed after the port check)", () => {
    expect(validateLaunch(baseValues(), inputFor("https://127.0.0.1"))).toEqual({
      error: schemeError("https:"),
    });
  });
});
