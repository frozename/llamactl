// Part of #517

import { describe, expect, test } from "bun:test";

import type { ModelHostSpecForEngine } from "../../src/engines/types.js";

import { ENGINES } from "../../src/engines/index.js";

const baseSpec: ModelHostSpecForEngine = {
  engine: "llamacpp",
  binary: "/some/path/llama-server",
  endpoint: { host: "127.0.0.1", port: 8090 },
  hostedModels: [{ rel: "granite-4.1-3b-GGUF/granite-4.1-3b-Q8_0.gguf" }],
  resources: { expectedMemoryGiB: 5 },
  extraArgs: ["--jinja"],
  timeoutSeconds: 60,
};

const specWithArgs = (extraArgs: readonly string[]): ModelHostSpecForEngine => ({
  ...baseSpec,
  extraArgs: [...extraArgs],
});

describe("llamacpp model-source flags in extraArgs", () => {
  test.each([
    ["-m", "/elsewhere/other.gguf"],
    ["--model", "/elsewhere/other.gguf"],
    ["-mu", "https://example.invalid/x.gguf"],
    ["--model-url", "https://example.invalid/x.gguf"],
    ["-hf", "org/repo"],
    ["-hfr", "org/repo"],
    ["--hf-repo", "org/repo"],
    ["-dr", "ai/model"],
    ["--docker-repo", "ai/model"],
  ] as const)("rejects the separate-token %s form", (flag, value) => {
    const result = ENGINES.llamacpp.validateSpec(
      specWithArgs(["--jinja", flag, value, "-ngl", "99"]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(flag);
      expect(result.error).toContain("hostedModels");
    }
  });

  test.each([
    ["--model=/elsewhere/other.gguf", "--model"],
    ["--model-url=https://example.invalid/x.gguf", "--model-url"],
    ["--hf-repo=org/repo", "--hf-repo"],
    ["--hf_repo=org/repo", "--hf-repo"],
    ["--model_url=https://example.invalid/x.gguf", "--model-url"],
    ["--docker_repo=ai/model", "--docker-repo"],
    ["-m=/elsewhere/other.gguf", "-m"],
  ] as const)("rejects the inline model-source form %s", (token, canonicalFlag) => {
    const result = ENGINES.llamacpp.validateSpec(specWithArgs(["--jinja", token, "-ngl", "99"]));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(canonicalFlag);
  });

  test("reports the first model-source offender", () => {
    const result = ENGINES.llamacpp.validateSpec(specWithArgs(["-hf", "org/repo", "-m", "x.gguf"]));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("-hf");
      expect(result.error).not.toContain("-m ");
    }
  });

  test.each([
    [["-md", "draft.gguf"]],
    [["--model-draft=draft.gguf"]],
    [["--spec-draft-model", "d.gguf"]],
    [["-hfd", "org/draft"]],
    [["--hf-repo-draft", "org/draft"]],
    [["-hff", "file.gguf"]],
    [["--alias", "m"]],
    [["--mmproj", "proj.gguf"]],
    [["--lora", "a.gguf"]],
    [["--jinja", "-ngl", "99"]],
    [[]],
  ] as const)("accepts non-model-source extraArgs %s", (extraArgs) => {
    const result = ENGINES.llamacpp.validateSpec(specWithArgs(extraArgs));
    expect(result).toEqual({ ok: true });
  });

  test("keeps the binary refusal ahead of model-source validation", () => {
    const result = ENGINES.llamacpp.validateSpec({
      ...baseSpec,
      binary: "",
      extraArgs: ["-m", "x"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/binary/i);
  });
});
