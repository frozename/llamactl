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

/** The `extraArgs` flag -> `osmos.json` key rows of the doc's mapping table. */
function mappingTable(): Record<string, string> {
  const rows: Record<string, string> = {};
  for (const line of DOC.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length !== 4 || cells[0] !== "" || cells[3] !== "") continue;
    const flag = /^`(--[a-z-]+)`$/.exec(cells[1] ?? "")?.[1];
    const key = cells[2];
    if (flag !== undefined && key !== undefined) rows[flag] = key;
  }
  return rows;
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
    expect(SRC).toContain(
      'return [args.dspark !== undefined ? "drafted_budget_gib" : "budget_gib", gib];',
    );
    for (const line of [
      'cfg["picks"] = resolveAssetPath(modelsDir, args.picks, "--picks");',
      'cfg["drafter"] = resolveAssetPath(modelsDir, args.dspark, "--dspark");',
      'cfg["max_context"] = Number(args.maxContext);',
      'if (args.parallel !== undefined) cfg["parallel"] = Number(args.parallel);',
      'if (args.maxTokens !== undefined) cfg["max_tokens"] = Number(args.maxTokens);',
      'if (args.noGuess === true) cfg["no_guess"] = true;',
    ]) {
      expect(SRC).toContain(line);
    }
    expect(mappingTable()).toEqual({
      "--picks": "`picks`",
      "--dspark": "`drafter`",
      "--budget": "`budget_gib`, or `drafted_budget_gib` when `--dspark` is set",
      "--max-context": "`max_context`",
      "--parallel": "`parallel`",
      "--max-tokens": "`max_tokens`",
      "--no-guess": "`no_guess`",
    });
    expect(Object.keys(mappingTable())).toEqual(osFlags());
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
    expect(LIBOSMOS_PROXY_CAPABILITIES.operations).not.toContain("embed");
    expect(flat(DOC)).toContain(
      "There are no embeddings, no token counting and no structured output.",
    );
  });

  test("L-endpoint", () => {
    const start = DOC.indexOf("## Capabilities");
    const fromHeading = start === -1 ? "" : DOC.slice(start);
    const nextHeading = fromHeading.indexOf("\n## ", 1);
    const section = flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
    expect(section).toContain(
      "Only `/v1/chat/completions` reaches osmos-api; `/v1/completions` and every other untranslated endpoint are refused with `unsupported-endpoint` before forwarding.",
    );
    expect(section).toContain("`unsupported-endpoint`");
    expect(section).toContain("`/v1/completions`");
    expect(section).not.toContain("`/infill`");
    expect(PROXY).toContain('"unsupported-endpoint"');
  });

  test("L-structured-output", () => {
    const start = DOC.indexOf("## Capabilities");
    const fromHeading = start === -1 ? "" : DOC.slice(start);
    const nextHeading = fromHeading.indexOf("\n## ", 1);
    const section = flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
    expect(section).toContain(
      "Anthropic Messages requests count too: an `output_config.format`, or the deprecated top-level `output_format`, whose `type` is a string other than `text` needs structured output, so the libosmos arm refuses it with `unsupported-structured-output` instead of letting osmos-api ignore the schema.",
    );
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

  test("L10b: capacity refuses a hard-linked config", () => {
    expect(OBS).toContain("nlink");
    expect(flat(DOC)).toMatch(/hard[- ]link/i);
    const start = DOC.indexOf("## Capacity");
    const fromHeading = start === -1 ? "" : DOC.slice(start);
    const nextHeading = fromHeading.indexOf("\n## ", 1);
    const section = flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
    expect(section).toMatch(/hard[- ]link/i);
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

  test("L-osmos-serve", () => {
    const start = DOC.indexOf("## Binary and endpoint");
    const fromHeading = start === -1 ? "" : DOC.slice(start);
    const nextHeading = fromHeading.indexOf("\n## ", 1);
    const section = flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
    expect(section).toContain("`osmos-serve`");
    expect(section).toContain("symlink");
    expect(section).toContain("validateSpec");
    expect(section).toContain(
      "so `osmos-serve` must be an executable regular file beside the real `osmos-api`, not merely beside the path a manifest names",
    );
    expect(SRC).toContain('"osmos-serve"');
  });

  test("L-osmos-dir", () => {
    const start = DOC.indexOf("## Config and launch");
    const fromHeading = start === -1 ? "" : DOC.slice(start);
    const nextHeading = fromHeading.indexOf("\n## ", 1);
    const section = flat(nextHeading === -1 ? fromHeading : fromHeading.slice(0, nextHeading));
    expect(section).toContain(
      "A `.osmos` that is already a symlink, live or dangling, or anything other than a directory when launch starts is refused before anything is chmodded or written.",
    );
    expect(SRC).toContain("libosmos refuses a symlinked or non-directory runtime dir");
  });
});
