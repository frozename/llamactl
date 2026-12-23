import { describe, expect, test } from "bun:test";

import { buildPlistEnv } from "../src/commands/agent-install/index.js";

describe("buildPlistEnv", () => {
  test("emits PATH plus only allowlisted non-secret env vars", () => {
    const processEnv: NodeJS.ProcessEnv = {
      PATH: "/opt/bin:/usr/bin",
      HOME: "/Users/agent",
      DEV_STORAGE: "/srv/dev",
      HF_HOME: "/srv/hf",
      TOKEN: "secret-token-must-not-leak",
      LLAMACTL_TOKEN: "secret-token-must-not-leak",
      AWS_SECRET_ACCESS_KEY: "secret-must-not-leak",
    };
    const overrides: Record<string, string> = {};
    const env = buildPlistEnv(processEnv, overrides);
    expect(env).toStrictEqual({
      PATH: "/opt/bin:/usr/bin",
      DEV_STORAGE: "/srv/dev",
      HF_HOME: "/srv/hf",
    });
    expect("TOKEN" in env).toBe(false);
    expect("LLAMACTL_TOKEN" in env).toBe(false);
    expect("AWS_SECRET_ACCESS_KEY" in env).toBe(false);
    expect("HOME" in env).toBe(false);
  });

  test("falls back to the launchd-safe default PATH when PATH is unset", () => {
    const processEnv: NodeJS.ProcessEnv = {
      DEV_STORAGE: "/srv/dev",
    };
    const overrides: Record<string, string> = {};
    const env = buildPlistEnv(processEnv, overrides);
    expect(env).toStrictEqual({
      PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
      DEV_STORAGE: "/srv/dev",
    });
  });

  test("drops allowlisted keys whose value is an empty string", () => {
    // Removing `&& val !== ""` from buildPlistEnv makes this case fail.
    const processEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      DEV_STORAGE: "",
      HF_HOME: "/srv/hf",
      LLAMA_CACHE: "",
    };
    const overrides: Record<string, string> = {};
    const env = buildPlistEnv(processEnv, overrides);
    expect(env).toStrictEqual({
      PATH: "/usr/bin",
      HF_HOME: "/srv/hf",
    });
    expect("DEV_STORAGE" in env).toBe(false);
    expect("LLAMA_CACHE" in env).toBe(false);
  });

  test("--env overrides win over inherited process env, including PATH", () => {
    const processEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      DEV_STORAGE: "/srv/dev",
      HF_HOME: "/srv/hf",
    };
    const overrides: Record<string, string> = {
      DEV_STORAGE: "/override/dev",
      PATH: "/override/bin:/usr/bin",
      EXTRA_KEY: "override-only",
    };
    const env = buildPlistEnv(processEnv, overrides);
    expect(env).toStrictEqual({
      PATH: "/override/bin:/usr/bin",
      DEV_STORAGE: "/override/dev",
      HF_HOME: "/srv/hf",
      EXTRA_KEY: "override-only",
    });
  });

  test("an override can materialize a key absent from the process env", () => {
    const processEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
    };
    const overrides: Record<string, string> = {
      DEV_STORAGE: "/override/dev",
    };
    const env = buildPlistEnv(processEnv, overrides);
    expect(env).toStrictEqual({
      PATH: "/usr/bin",
      DEV_STORAGE: "/override/dev",
    });
  });

  test("preserves PATH-first key order with allowlist keys in declaration order", () => {
    const processEnv: NodeJS.ProcessEnv = {
      AI_ROOT: "/srv/ai",
      DEV_STORAGE: "/srv/dev",
      HF_HOME: "/srv/hf",
      LLAMA_CACHE: "/srv/llama-cache",
      LLAMA_CPP_CACHE: "/srv/llama-cpp-cache",
      LLAMA_CPP_MODELS: "/srv/llama-models",
      LLAMA_CPP_ROOT: "/opt/llama-cpp",
      OLLAMA_MODELS: "/srv/ollama",
      HUGGINGFACE_HUB_CACHE: "/srv/hf-hub",
      PATH: "/usr/bin",
    };
    const overrides: Record<string, string> = {};
    const env = buildPlistEnv(processEnv, overrides);
    expect(Object.keys(env)).toEqual([
      "PATH",
      "DEV_STORAGE",
      "HF_HOME",
      "LLAMA_CPP_ROOT",
      "LLAMA_CPP_MODELS",
      "LLAMA_CPP_CACHE",
      "LLAMA_CACHE",
      "HUGGINGFACE_HUB_CACHE",
      "OLLAMA_MODELS",
      "AI_ROOT",
    ]);
  });

  test("reads nothing from the ambient process env", () => {
    // Ambient env is irrelevant: two calls with different literals differ.
    const first: NodeJS.ProcessEnv = { PATH: "/a/bin", DEV_STORAGE: "/first" };
    const second: NodeJS.ProcessEnv = { PATH: "/b/bin", DEV_STORAGE: "/second" };
    const noOverrides: Record<string, string> = {};
    expect(buildPlistEnv(first, noOverrides)).toStrictEqual({
      PATH: "/a/bin",
      DEV_STORAGE: "/first",
    });
    expect(buildPlistEnv(second, noOverrides)).toStrictEqual({
      PATH: "/b/bin",
      DEV_STORAGE: "/second",
    });
  });

  test("accepts frozen inputs without mutating them", () => {
    const processEnv: Readonly<NodeJS.ProcessEnv> = Object.freeze({
      PATH: "/usr/bin",
      DEV_STORAGE: "/srv/dev",
      HF_HOME: "",
    });
    const overrides: Readonly<Record<string, string>> = Object.freeze({
      HF_HOME: "/override/hf",
    });
    const env = buildPlistEnv(processEnv, overrides);
    expect(env).toStrictEqual({
      PATH: "/usr/bin",
      DEV_STORAGE: "/srv/dev",
      HF_HOME: "/override/hf",
    });
    // Inputs are untouched.
    expect(processEnv["HF_HOME"]).toBe("");
  });
});
