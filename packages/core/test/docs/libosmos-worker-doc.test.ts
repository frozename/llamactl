// Part of #557
import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

import { sanitizeLibosmosGreedyBody } from "../../src/engines/libosmos.js";
import { LIBOSMOS_PROXY_CAPABILITIES } from "../../src/routing/capabilities.js";
import { existsSync, readFileSync } from "../../src/safe-fs.js";

const REPO = resolve(import.meta.dir, "../../../..");

function readOrEmpty(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function flat(s: string): string {
  return s.replaceAll(/\s+/g, " ");
}

const DOC = readOrEmpty(join(REPO, "docs/libosmos-worker.md"));
const SRC = readOrEmpty(join(REPO, "packages/core/src/engines/libosmos.ts"));
const OBS = readOrEmpty(join(REPO, "packages/remote/src/workload/inference-observations.ts"));
const PROXY = readOrEmpty(join(REPO, "packages/core/src/openaiProxy.ts"));

function dashDashLiterals(body: string): string[] {
  return [...body.matchAll(/"(--[^"]+)"/g)]
    .map((match) => match[1])
    .filter((flag): flag is string => flag !== undefined);
}

function osFlags(): string[] {
  const body = /const OS_FLAGS = new Set\(\[([\s\S]*?)\]\)/.exec(SRC)?.[1] ?? "";
  return dashDashLiterals(body);
}

function ownedFlags(): string[] {
  const body = /const OWNED_FLAGS = new Set\(\[([\s\S]*?)\]\)/.exec(SRC)?.[1] ?? "";
  return dashDashLiterals(body);
}

describe("#557 libosmos worker doc", () => {
  test("L1: document title", () => {
    expect(DOC).not.toBe("");
    expect(DOC.startsWith("# libosmos inference workers")).toBe(true);
  });

  test("L2: binary and endpoint", () => {
    expect(DOC).not.toBe("");
    expect(SRC).toContain('basename(spec.binary) !== "osmos-api"');
    expect(SRC).toContain('spec.endpoint.host !== "127.0.0.1"');
    expect(flat(DOC)).toContain("`osmos-api`");
    expect(flat(DOC)).toContain("`127.0.0.1`");
    expect(flat(DOC)).toContain("absolute");
  });

  test("L3: flags kept in sync with source", () => {
    expect(DOC).not.toBe("");
    const flags = osFlags();
    expect(flags).toEqual([
      "--picks",
      "--dspark",
      "--budget",
      "--max-context",
      "--parallel",
      "--max-tokens",
      "--no-guess",
    ]);
    expect(flags).toHaveLength(7);
    for (const flag of flags) {
      expect(DOC).toContain(`\`${flag}\``);
    }

    const owned = ownedFlags();
    expect(owned).toEqual(["--config", "--host", "--port", "--engine"]);
    for (const flag of owned) {
      expect(DOC).toContain(`\`${flag}\``);
    }

    for (const token of ["--overlay", "-m", "--model", "--eos", "--temperature"]) {
      expect(DOC).toContain(`\`${token}\``);
    }
  });

  test("L4: osmos.json mapping", () => {
    expect(DOC).not.toBe("");
    expect(DOC).toContain("`.osmos/osmos.json`");
    for (const key of [
      "picks",
      "drafter",
      "budget_gib",
      "drafted_budget_gib",
      "max_context",
      "parallel",
      "max_tokens",
      "no_guess",
    ]) {
      expect(DOC).toContain(`\`${key}\``);
    }
    expect(SRC).toContain('cfg["drafter"]');
    expect(SRC).toContain('"drafted_budget_gib" : "budget_gib"');
    expect(SRC).toContain('cfg["no_guess"] = true');
    expect(SRC).toContain('"--max-context is required"');
    expect(flat(DOC)).toMatch(/--max-context`? is required/);
  });

  test("L5: value rules", () => {
    expect(DOC).not.toBe("");
    expect(SRC).toContain("const INT_MAX = 10_000_000;");
    expect(SRC).toContain(
      '--budget value must be a positive decimal number of GiB (e.g. 80 or 80.5) or "auto"',
    );
    expect(flat(DOC)).toContain("10,000,000");
    expect(flat(DOC)).toContain("GiB");
    expect(flat(DOC)).toContain('"auto"');
  });

  test("L6: readiness", () => {
    expect(DOC).not.toBe("");
    expect(SRC).toContain('path: "/health"');
    expect(SRC).toContain('expectJson: { status: "ok" }');
    expect(flat(DOC)).toContain("GET /health");
    expect(flat(DOC)).toContain('{"status":"ok"}');
    expect(flat(DOC)).toContain("/v1/models");
    expect(flat(DOC)).toMatch(/only add/i);
  });

  test("L7: greedy rewrite", () => {
    expect(DOC).not.toBe("");
    expect(sanitizeLibosmosGreedyBody({ temperature: 0.7, top_p: 0.9, stop: ["x"], n: 2 })).toEqual(
      ["temperature", "top_p", "stop", "n"],
    );
    expect(PROXY).toContain('event: "libosmos_greedy_rewrite"');
    expect(flat(DOC)).toContain("`libosmos_greedy_rewrite`");
    expect(flat(DOC)).toContain("`temperature`");
    expect(flat(DOC)).toContain("`top_p`");
    expect(flat(DOC)).toContain("`stop`");
    expect(flat(DOC)).toContain("`n`");
    expect(flat(DOC)).toMatch(/stop[^.]*(dropped|drops)/i);
  });

  test("L8: capabilities", () => {
    expect(DOC).not.toBe("");
    expect(LIBOSMOS_PROXY_CAPABILITIES.operations).toEqual(["generate"]);
    expect(LIBOSMOS_PROXY_CAPABILITIES.modalities).toEqual(["text"]);
    expect(LIBOSMOS_PROXY_CAPABILITIES.structuredOutput).toBe(false);
    expect(LIBOSMOS_PROXY_CAPABILITIES.tokenCounting).toBe(false);
    expect(flat(DOC)).toContain("`LIBOSMOS_PROXY_CAPABILITIES`");
    expect(flat(DOC)).toContain("/v1/chat/completions");
    expect(flat(DOC)).toMatch(/embedding/i);
    expect(flat(DOC)).toMatch(/structured output/i);
    expect(flat(DOC)).toMatch(/token count/i);
  });

  test("L9: identity and models root", () => {
    expect(DOC).not.toBe("");
    expect(SRC).toContain('const OS_ID_PREFIX = "osmos-";');
    expect(SRC).toContain("const PACK_MAX_BYTES = 63;");
    expect(SRC).toContain('"libosmos does not support LoRA or dflash settings"');
    expect(SRC).toContain('"libosmos requires LLAMACTL_MODELS_DIR or LLAMA_CPP_MODELS"');
    expect(flat(DOC)).toContain("`osmos-<pack>`");
    expect(flat(DOC)).toContain("63 bytes");
    expect(flat(DOC)).toContain("`LLAMACTL_MODELS_DIR`");
    expect(flat(DOC)).toContain("`LLAMA_CPP_MODELS`");
    expect(flat(DOC)).toContain("LoRA");
    expect(flat(DOC)).toContain("dflash");
  });

  test("L10: capacity", () => {
    expect(DOC).not.toBe("");
    expect(OBS).toContain("parsed.data.parallel ?? 1");
    expect(OBS).toContain("max_context");
    expect(flat(DOC)).toMatch(/capacity/i);
    expect(flat(DOC)).toMatch(/parallel[^.]*defaults? to `?1`?/i);
  });

  test("L11: example manifest", () => {
    expect(DOC).not.toBe("");
    const yaml = /```yaml\n([\s\S]*?)```/.exec(DOC)?.[1] ?? "";
    expect(yaml).not.toBe("");
    expect(yaml).toContain("engine: libosmos");
    expect(yaml).toContain("host: 127.0.0.1");
    expect(yaml).toContain("path: /health");
    expect(yaml).toContain("status: ok");
    expect(yaml).toContain("--max-context");

    const flags = [...yaml.matchAll(/^\s*- (--[a-z-]+)/gm)]
      .map((match) => match[1])
      .filter((flag): flag is string => flag !== undefined);
    expect(flags.length).toBeGreaterThanOrEqual(2);
    for (const flag of flags) {
      expect(osFlags()).toContain(flag);
    }
  });
});
