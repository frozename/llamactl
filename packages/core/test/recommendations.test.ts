import { describe, expect, test } from "bun:test";

import { expandRequestedProfile, recommendationsForProfile } from "../src/recommendations.js";
import { MACHINE_PROFILES } from "../src/types.js";

/**
 * Recommendation-ladder safety: the rels picked for each machine
 * profile must actually fit that profile's memory envelope.
 *
 * The existence of a recommendation is a contract — operators trust
 * `llamactl recommendations` enough to wire the rel into a workload
 * manifest unmodified. A row that picks an OOM-bound quant is a
 * silent footgun: the bench passes (transient process), `apply -f`
 * starts the server, the workload phase reports Running, and then
 * `/v1/chat/completions` fails with `Compute error.` only when a real
 * inference request hits the kernel and Metal exceeds its working-set
 * cap. By that point the operator has already shaped a workload around
 * the wrong rel.
 *
 * The 16 GiB profile gets a particularly tight envelope: Apple Silicon
 * caps `recommendedMaxWorkingSetSize` at ~12.7 GB on a 16 GiB M-class
 * chip — that's the GPU residency ceiling, not free RAM. Anything
 * larger than that for the model weights alone is unworkable. We carry
 * a small fudge-factor below for KV cache + Metal compute buffers.
 */

/**
 * The fit-envelope contract is about the SHIPPED ladder (builtin
 * presets + the qwen profile tables), not whatever the operator has
 * promoted on the machine running the suite. `LLAMACTL_TEST_PROFILE`
 * reroots every runtime path — including LOCAL_AI_PRESET_OVERRIDES_FILE
 * — under a directory that does not exist, so both override layers
 * (env vars and the promotions file) resolve empty and the assertions
 * below always see the builtin defaults.
 */
const HERMETIC_ENV: NodeJS.ProcessEnv = {
  LLAMACTL_TEST_PROFILE: "/nonexistent/llamactl-fit-envelope-test",
};

const MAX_MODEL_SIZE_BY_PROFILE_GB: Record<string, number> = {
  "mac-mini-16g": 11.5,
  // balanced ≈ 32 GiB profile; Metal cap there is ~24 GB. Leave room for KV/buffers.
  balanced: 22,
  // macbook-pro-48g — Metal cap ~36 GB; allow up to ~32 for the rel.
  "macbook-pro-48g": 32,
  // large-128g — platform-neutral box; the shipped ladder stays well inside.
  "large-128g": 96,
  "small-16g": 11.5,
  "standard-48g": 32,
  "large-64g": 48,
  "large-96g": 72,
};

/**
 * Approximate file size in bytes derived from the rel name's quant
 * tag + the family's known parameter count. Cheap heuristic — we
 * don't HTTP-fetch HF for this test; the catalog ladder shouldn't
 * depend on network. Tuned against the actual unsloth GGUF sizes
 * for the families we recommend today.
 */
/** Family base parameter counts (B params). */
function familyParamsB(rel: string): number {
  if (rel.startsWith("Qwen3.6-35B-A3B-GGUF/")) return 35;
  if (rel.startsWith("Qwen3.5-27B-GGUF/")) return 27;
  if (rel.startsWith("gemma-4-E4B-it-GGUF/")) return 7.5;
  if (rel.startsWith("gemma-4-26B-A4B-it-GGUF/")) return 26;
  if (rel.startsWith("gemma-4-31B-it-GGUF/")) return 31;
  throw new Error(`unknown family for size estimate: ${rel}`);
}

/**
 * Bits per weight by quant tag, biased high so we err toward
 * marking a recommendation as too-large rather than too-small.
 */
function quantBitsPerWeight(rel: string, fname: string): number {
  if (fname.includes("IQ1_M")) return 2.3;
  if (/IQ2_(?:M|XS|XXS)/.test(fname)) return 2.6;
  if (fname.includes("Q2_K")) return 2.85;
  if (/IQ3|Q3_K_S/.test(fname)) return 3.5;
  if (fname.includes("Q3_K_M")) return 3.85;
  if (fname.includes("Q3_K_XL")) return 4.0;
  if (/IQ4|Q4_0|Q4_K_S/.test(fname)) return 4.65;
  if (/Q4_K_M|Q4_K_XL|Q4_1/.test(fname)) return 5.0;
  if (fname.includes("Q5_K")) return 5.85;
  if (fname.includes("Q6_K")) return 6.85;
  if (/Q8_0|Q8_K_XL/.test(fname)) return 8.5;
  if (/BF16|F16/.test(fname)) return 16;
  throw new Error(`unknown quant for size estimate: ${rel}`);
}

function estimateRelSizeGb(rel: string): number {
  const fname = rel.split("/").pop() ?? rel;
  const paramsB = familyParamsB(rel);
  const bpw = quantBitsPerWeight(rel, fname);
  return (paramsB * 1e9 * bpw) / 8 / 1e9;
}

describe("recommendationsForProfile — fit-envelope guarantees", () => {
  for (const profile of MACHINE_PROFILES) {
    test(`every rel for ${profile} fits the profile's max model size`, () => {
      const rows = recommendationsForProfile(profile, HERMETIC_ENV);
      const ceiling = MAX_MODEL_SIZE_BY_PROFILE_GB[profile]!;
      for (const row of rows) {
        const sizeGb = estimateRelSizeGb(row.rel);
        if (sizeGb > ceiling) {
          throw new Error(
            `${profile}/${row.target}: rel '${row.rel}' is ~${sizeGb.toFixed(1)} GB, ` +
              `over the ${String(ceiling)} GB ceiling for this profile`,
          );
        }
      }
    });
  }

  test("mac-mini-16g qwen slot picks IQ2_M (proven-fit on M4)", () => {
    const rows = recommendationsForProfile("mac-mini-16g", HERMETIC_ENV);
    const qwen = rows.find((r) => r.target === "qwen");
    expect(qwen).toBeDefined();
    expect(qwen!.rel).toBe("Qwen3.6-35B-A3B-GGUF/Qwen3.6-35B-A3B-UD-IQ2_M.gguf");
  });

  test("mac-mini-16g qwen27 slot picks the 16g-fit rel, not Q5_K_XL", () => {
    const rows = recommendationsForProfile("mac-mini-16g", HERMETIC_ENV);
    const qwen27 = rows.find((r) => r.target === "qwen27");
    expect(qwen27).toBeDefined();
    expect(qwen27!.rel).toBe("Qwen3.5-27B-GGUF/Qwen3.5-27B-UD-IQ2_M.gguf");
  });

  test("balanced + macbook-pro-48g still get the larger qwen rels", () => {
    const balancedQwen = recommendationsForProfile("balanced", HERMETIC_ENV).find(
      (r) => r.target === "qwen",
    );
    expect(balancedQwen!.rel).toBe("Qwen3.6-35B-A3B-GGUF/Qwen3.6-35B-A3B-UD-Q4_K_M.gguf");
    const proQwen = recommendationsForProfile("macbook-pro-48g", HERMETIC_ENV).find(
      (r) => r.target === "qwen",
    );
    expect(proQwen!.rel).toBe("Qwen3.6-35B-A3B-GGUF/Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf");
    const proQwen27 = recommendationsForProfile("macbook-pro-48g", HERMETIC_ENV).find(
      (r) => r.target === "qwen27",
    );
    expect(proQwen27!.rel).toBe("Qwen3.5-27B-GGUF/Qwen3.5-27B-UD-Q5_K_XL.gguf");
  });

  test("large-128g qwen row recommends the 131072 ctx", () => {
    const rows = recommendationsForProfile("large-128g", HERMETIC_ENV);
    const qwen = rows.find((r) => r.target === "qwen");
    expect(qwen).toBeDefined();
    expect(qwen!.ctx).toBe("131072");
  });

  test('expandRequestedProfile("all") covers every machine profile', () => {
    const profiles = expandRequestedProfile("all", HERMETIC_ENV);
    expect(profiles).toEqual([...MACHINE_PROFILES]);
    expect(profiles).toContain("large-128g");
  });
});
