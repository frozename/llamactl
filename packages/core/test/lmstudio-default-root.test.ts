// Issue #335 batch 110: pin `defaultLMStudioRoot`, the placeholder the UI
// shows. It is `defaultRoots()[0]`, so the ordering of the candidates and
// the trim/emptiness rules on the two env vars are the contract.
import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

import { defaultLMStudioRoot } from "../src/lmstudio.js";

const MISSING_PROFILE = "/nonexistent/llamactl-335/profile";
const MISSING_OVERRIDE = "/nonexistent/llamactl-335/models";

// Every case passes an explicit env so the assertions can't drift with the
// operator's own LMSTUDIO_MODELS_DIR / LLAMACTL_TEST_PROFILE.
const productionDefault = (): string => join(homedir(), ".lmstudio", "models");

describe("lmstudio.defaultLMStudioRoot", () => {
  test("uses the ~/.lmstudio/models default for an empty env", () => {
    const env = {} as NodeJS.ProcessEnv;
    expect(defaultLMStudioRoot(env)).toBe(productionDefault());
    expect(defaultLMStudioRoot(env)).not.toBe(join(homedir(), ".cache", "lm-studio", "models"));
  });

  test("returns a non-existent LMSTUDIO_MODELS_DIR unchanged", () => {
    // No existence check here (unlike detectLMStudioRoot), so the placeholder
    // still points at the operator's configured dir before it is created.
    const env = { LMSTUDIO_MODELS_DIR: MISSING_OVERRIDE } as NodeJS.ProcessEnv;
    expect(defaultLMStudioRoot(env)).toBe(MISSING_OVERRIDE);
    expect(defaultLMStudioRoot(env)).not.toBe(productionDefault());
  });

  test("ignores an empty LMSTUDIO_MODELS_DIR", () => {
    const env = { LMSTUDIO_MODELS_DIR: "" } as NodeJS.ProcessEnv;
    expect(defaultLMStudioRoot(env)).toBe(productionDefault());
  });

  test("uses the profile-scoped dir under LLAMACTL_TEST_PROFILE", () => {
    const env = { LLAMACTL_TEST_PROFILE: MISSING_PROFILE } as NodeJS.ProcessEnv;
    expect(defaultLMStudioRoot(env)).toBe(join(MISSING_PROFILE, "ai-models/lmstudio"));
    expect(defaultLMStudioRoot(env)).not.toBe(productionDefault());
  });

  test("prefers LMSTUDIO_MODELS_DIR over the test profile", () => {
    const env = {
      LLAMACTL_TEST_PROFILE: MISSING_PROFILE,
      LMSTUDIO_MODELS_DIR: MISSING_OVERRIDE,
    } as NodeJS.ProcessEnv;
    expect(defaultLMStudioRoot(env)).toBe(MISSING_OVERRIDE);
  });

  test("ignores a whitespace-only LLAMACTL_TEST_PROFILE", () => {
    const env = { LLAMACTL_TEST_PROFILE: "   " } as NodeJS.ProcessEnv;
    expect(defaultLMStudioRoot(env)).toBe(productionDefault());
  });

  test("trims a padded LLAMACTL_TEST_PROFILE before joining", () => {
    const env = { LLAMACTL_TEST_PROFILE: `  ${MISSING_PROFILE}  ` } as NodeJS.ProcessEnv;
    expect(defaultLMStudioRoot(env)).toBe(join(MISSING_PROFILE, "ai-models/lmstudio"));
  });
});
