// Part of #522: rolling back a preset promotion or a pulled candidate
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";

import { BUILTIN_CATALOG } from "../../../src/catalog.js";
import {
  deletePresetOverride,
  ExperimentalPresetPromotionError,
  formatPromotionsList,
  readPresetOverrides,
  resolvePreset,
  writePresetOverride,
} from "../../../src/presets.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "../../../src/safe-fs.js";
import { uninstall } from "../../../src/uninstall.js";
import { envForTemp, makeTempRuntime } from "../../helpers.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Rolling back a promotion or a pulled candidate/);

function section(): string {
  expect(S, "missing section").toBeDefined();
  return flat(S ?? "");
}

const presetsSrc = readOrEmpty(join(REPO, "packages/core/src/presets.ts"));
const envSrc = readOrEmpty(join(REPO, "packages/core/src/env.ts"));
const coreUninstallSrc = readOrEmpty(join(REPO, "packages/core/src/uninstall.ts"));
const cliCatalogSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/catalog.ts"));
const cliUninstallSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/uninstall.ts"));
const routerSrc = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
const mutationsSrc = readOrEmpty(join(REPO, "packages/mcp/src/tools/mutations.ts"));
const dispatchSrc = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));

let temp: ReturnType<typeof makeTempRuntime>;
let originalEnv: NodeJS.ProcessEnv;

function currentEnv(): NodeJS.ProcessEnv {
  return {
    ...envForTemp(temp),
    LOCAL_AI_QUALIFICATION_OVERRIDES_FILE: join(temp.runtimeDir, "q.tsv"),
  };
}

function presetOverridesFile(): string {
  return join(temp.runtimeDir, "preset-overrides.tsv");
}

function writeModelFile(rel: string): void {
  const path = join(temp.modelsDir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

function builtinRel(id: string): string {
  const row = BUILTIN_CATALOG.find((candidate) => candidate.id === id);
  expect(row, `catalog row ${id}`).toBeDefined();
  if (!row) throw new Error(`missing catalog row ${id}`);
  return row.rel;
}

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

describe("#522 rolling back a preset promotion or a pulled candidate", () => {
  beforeEach(() => {
    temp = makeTempRuntime();
    originalEnv = { ...process.env };
    for (const [key, value] of Object.entries(currentEnv())) {
      if (value !== undefined) process.env[key] = value;
    }
    mkdirSync(temp.runtimeDir, { recursive: true });
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) Reflect.deleteProperty(process.env, key);
    }
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value !== undefined) process.env[key] = value;
    }
    temp.cleanup();
  });

  test("T1: section is placed after pull candidate rows and before the GLM eval record", () => {
    const s = section();
    expect(s).toContain("`llamactl uninstall <rel> [--force]`");

    const heading = "### Rolling back a promotion or a pulled candidate";
    const at = doc.indexOf(heading);
    expect(at, "section heading present").toBeGreaterThanOrEqual(0);
    expect(at, "after the pull candidate-row section").toBeGreaterThan(
      doc.indexOf("### What `llamactl pull` does with a candidate row"),
    );
    expect(at, "before the GLM eval record").toBeLessThan(
      doc.indexOf("## GLM-5.3-Flash z13 eval record"),
    );
  });

  test("T2: catalog promote output and failure strings are documented", () => {
    const s = section();
    expectNeedles(s, [
      "`llamactl catalog promote <profile> <best|vision|balanced|fast> <rel-or-alias>`",
      "`Promoted <rel>`",
      "`profile=<profile> preset=<preset>`",
      "kept verbatim",
      "`Unknown model target: <arg>`",
      "`Unknown profile: <profile>`",
      "`Unknown preset: <preset> (expected best|vision|balanced|fast)`",
      "`promote: remote call to '<node>' failed: <message>`",
    ]);

    const body = enclosingBody(cliCatalogSrc, "async function runPromote(");
    expect(body, "runPromote signature").not.toBe("");
    expect(body).toContain("process.stdout.write(`Promoted ${rel}\\n`)");
    expect(body).toContain("profile=${normalized} preset=${preset}");
    expect(cliCatalogSrc).toContain('targetArg.endsWith(".gguf") || targetArg.includes("/")');
    expect(cliCatalogSrc).toContain("Unknown model target: ");
    expect(cliCatalogSrc).toContain("promote: remote call to '");
  });

  test("T3: preset override writer rewrites valid rows and drops comments and malformed rows", () => {
    const s = section();
    expectNeedles(s, [
      "`LOCAL_AI_PRESET_OVERRIDES_FILE`",
      "`preset-overrides.tsv` under the runtime dir",
      "`writePresetOverride` (`packages/core/src/presets.ts`)",
      "appends the new row at the end of the file",
      "drops `#` comments and malformed rows",
    ]);

    expect(envSrc).toContain('join(runtimeDir, "preset-overrides.tsv")');
    expect(presetsSrc).toContain("export function writePresetOverride(");

    const file = presetOverridesFile();
    writeFileSync(
      file,
      "# note\n" +
        "balanced\tfast\tA/a.gguf\t2026-01-01T00:00:00+0000\n" +
        "garbage\n" +
        "macbook-pro-48g\tbest\tB/b.gguf\t2026-01-01T00:00:00+0000\n",
    );

    writePresetOverride("balanced", "fast", "C/c.gguf", currentEnv());

    const body = readFileSync(file, "utf8");
    const lines = body.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]?.startsWith("macbook-pro-48g\tbest\tB/b.gguf\t")).toBe(true);
    expect(lines[1]).toMatch(
      /^balanced\tfast\tC\/c\.gguf\t\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}$/,
    );
    expect(body).not.toContain("# note");
    expect(body).not.toContain("garbage");

    const rows = readPresetOverrides(file);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => `${row.profile}\t${row.preset}\t${row.rel}`)).toEqual([
      "macbook-pro-48g\tbest\tB/b.gguf",
      "balanced\tfast\tC/c.gguf",
    ]);
  });

  test("T4: catalog promotions readout and empty-state exit are documented", () => {
    const s = section();
    expectNeedles(s, [
      "`llamactl catalog promotions`",
      "`profile=<profile> preset=<preset> model=<rel> updated_at=<updated_at>`",
      "`No preset promotions recorded`",
      "exits 1",
    ]);

    const body = enclosingBody(cliCatalogSrc, "async function runPromotions(");
    expect(body, "runPromotions signature").not.toBe("");
    expect(body).toContain("No preset promotions recorded");
    expect(body).toContain("return 1;");
    expect(
      formatPromotionsList([
        { profile: "balanced", preset: "fast", rel: "C/c.gguf", updated_at: "u" },
      ]),
    ).toBe("profile=balanced preset=fast model=C/c.gguf updated_at=u");
  });

  test("T5: rollback has no CLI unpromote but has tRPC MCP and ops-chat levers", () => {
    const s = section();
    expectNeedles(s, [
      "no `unpromote` verb",
      "`promoteDelete` procedure (`packages/remote/src/router.ts`)",
      "`llamactl.catalog.promoteDelete` (`packages/mcp/src/tools/mutations.ts`)",
      "`dryRun: true`",
      "`would remove (<profile>, <preset>) → <rel>`",
      "`no promotion found for (<profile>, <preset>) — no-op`",
      "`mutation-destructive` (`packages/remote/src/ops-chat/dispatch.ts`)",
      "deletes the file when the last row goes",
    ]);

    const runCatalog = enclosingBody(cliCatalogSrc, "export async function runCatalog(");
    expect(runCatalog, "runCatalog signature").not.toBe("");
    expect(runCatalog).not.toContain('"unpromote"');
    expect(cliCatalogSrc).not.toContain("deletePresetOverride");
    expect(routerSrc).toContain("promoteDelete: t.procedure");
    expect(routerSrc).toContain("presets.deletePresetOverride(input.profile, input.preset)");
    expect(mutationsSrc).toContain('"llamactl.catalog.promoteDelete"');
    expect(mutationsSrc).toContain("`would remove (${profile}, ${preset}) → ${match.rel}`");
    expect(mutationsSrc).toContain("`no promotion found for (${profile}, ${preset}) — no-op`");
    expect(dispatchSrc).toMatch(
      /name: "llamactl\.catalog\.promoteDelete",\s*tier: "mutation-destructive"/,
    );

    const file = presetOverridesFile();
    writePresetOverride("balanced", "fast", "C/c.gguf", currentEnv());
    expect(readPresetOverrides(file)).toHaveLength(1);
    expect(deletePresetOverride("balanced", "fast", currentEnv())).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(deletePresetOverride("balanced", "fast", currentEnv())).toBe(false);
  });

  test("T6: uninstall sweep shape and force behavior are documented", () => {
    const s = section();
    expectNeedles(s, [
      "`llamactl uninstall <rel> [--force]`",
      "`packages/core/src/uninstall.ts`",
      "`packages/cli/src/commands/uninstall.ts`",
      "first path segment",
      "shards 2..N stay on disk",
      "`deepseek41-flash-1017-ud-iq1m`",
      "`--force`",
      "`pruned promotion overrides for <rel>`",
    ]);

    expect(coreUninstallSrc).toContain("rmSync(modelDir, { recursive: true, force: true })");
    expect(coreUninstallSrc).toContain("rel.slice(0, slash)");
    expect(cliUninstallSrc).toContain("Usage: llamactl uninstall <rel> [--force]");
  });

  test("T6a: flat layout uninstall removes only the requested shard", () => {
    const s = section();
    expect(s).toContain("shards 2..N stay on disk");

    const rel = "Flat-GGUF/X-00001-of-00002.gguf";
    const sibling = "Flat-GGUF/X-00002-of-00002.gguf";
    writeModelFile(rel);
    writeModelFile(sibling);

    const report = uninstall({ rel });
    expect(report.code).toBe(0);
    expect(existsSync(join(temp.modelsDir, rel))).toBe(false);
    expect(existsSync(join(temp.modelsDir, sibling))).toBe(true);
    expect(existsSync(join(temp.modelsDir, "Flat-GGUF"))).toBe(true);
    expect(report.actions.some((action) => action.startsWith("  removed empty dir"))).toBe(false);
  });

  test("T6b: nested builtin layout uninstall sweeps the first path segment", () => {
    const s = section();
    expect(s).toContain("first path segment");
    expect(s).toContain("`deepseek41-flash-1017-ud-iq1m`");

    const iq1sRel = builtinRel("deepseek41-flash-1017-ud-iq1s");
    const iq1mRel = builtinRel("deepseek41-flash-1017-ud-iq1m");
    const prefix = "DeepSeek-V4.1-Flash-1017-GGUF-unsloth/2688c0c3/";
    expect(iq1sRel.startsWith(prefix)).toBe(true);
    expect(iq1mRel.startsWith(prefix)).toBe(true);
    const iq1sShard2 = iq1sRel.replace("-00001-of-00005.gguf", "-00002-of-00005.gguf");
    expect(iq1sShard2).not.toBe(iq1sRel);

    writeModelFile(iq1sRel);
    writeModelFile(iq1mRel);
    writeModelFile(iq1sShard2);

    const report = uninstall({ rel: iq1sRel });
    expect(report.code).toBe(0);
    expect(report.scope).toBe("candidate");
    expect(existsSync(join(temp.modelsDir, "DeepSeek-V4.1-Flash-1017-GGUF-unsloth"))).toBe(false);
    expect(existsSync(join(temp.modelsDir, iq1mRel))).toBe(false);
    expect(report.actions.some((action) => action.startsWith("  removed empty dir "))).toBe(true);
  });

  test("T6c: force uninstall prunes only the target promotion rows", () => {
    const s = section();
    expect(s).toContain("`pruned promotion overrides for <rel>`");

    const rel = "Flat-GGUF/X-00001-of-00002.gguf";
    const rows =
      `balanced\tfast\t${rel}\t2026-01-01T00:00:00+0000\n` +
      "macbook-pro-48g\tbest\tOther-GGUF/other.gguf\t2026-01-01T00:00:00+0000\n";
    writeModelFile(rel);
    writeModelFile("Flat-GGUF/X-00002-of-00002.gguf");
    writeFileSync(presetOverridesFile(), rows);

    const withoutForce = uninstall({ rel });
    expect(withoutForce.code).toBe(0);
    const kept = readFileSync(presetOverridesFile(), "utf8");
    expect(kept).toContain(`balanced\tfast\t${rel}\t`);
    expect(kept).toContain("Other-GGUF/other.gguf");

    writeModelFile(rel);
    writeFileSync(presetOverridesFile(), rows);
    const forced = uninstall({ rel, force: true });
    expect(forced.code).toBe(0);
    const pruned = readFileSync(presetOverridesFile(), "utf8");
    expect(pruned).not.toContain(`balanced\tfast\t${rel}\t`);
    expect(pruned).toContain("Other-GGUF/other.gguf");
    expect(forced.actions).toContain(`  pruned promotion overrides for ${rel}`);
  });

  test("T7: experimental refusal and pin skip claims match the source", () => {
    const s = section();
    expectNeedles(s, [
      "An experimental rel is refused too",
      "throws `ExperimentalPresetPromotionError` before it touches the file",
      "`catalog promote: <refusal>` on stderr and exits 1",
      "leaves the row on disk, but `resolvePreset` skips it",
      "falls through to the next layer",
      "`skippedExperimental`",
      "the builtin is returned even when it is pinned experimental",
    ]);
    // The sentences a reviewer read as "promote does not refuse" / "a pin
    // stops routing" are gone in favour of the explicit ones above.
    expect(s).not.toContain("The refusal for an experimental rel is the one under");
    expect(s).not.toContain("so the row can stay on disk and stop routing");

    const writer = enclosingBody(presetsSrc, "export function writePresetOverride(");
    expect(writer, "writePresetOverride signature").not.toBe("");
    expect(writer).toContain("presetPromotionRefusal(rel, env, resolved)");
    expect(writer).toContain("throw new ExperimentalPresetPromotionError(refusal, rel)");
    expect(writer.indexOf("presetPromotionRefusal(")).toBeLessThan(
      writer.indexOf("atomicWriteFile("),
    );
    const resolver = enclosingBody(presetsSrc, "export function resolvePreset(");
    expect(resolver, "resolvePreset signature").not.toBe("");
    expect(resolver).toContain("catalogQualificationStages(resolved)");
    expect(resolver).toContain('skipped.push({ source: "file", rel: fileOverride.rel })');

    const exec = enclosingBody(cliCatalogSrc, "async function executePromote(");
    expect(exec, "executePromote signature").not.toBe("");
    expect(exec).toContain("err instanceof presets.ExperimentalPresetPromotionError");
    expect(exec).toContain("process.stderr.write(`catalog promote: ${err.message}\\n`)");
    expect(cliCatalogSrc).toContain("if (!ok) return 1;");

    const expRel = BUILTIN_CATALOG.find((row) => row.qualification?.stage === "experimental")?.rel;
    expect(expRel, "builtin catalog has an experimental rel").toBeDefined();
    if (expRel === undefined) return;
    const file = presetOverridesFile();
    expect(() => {
      writePresetOverride("macbook-pro-48g", "best", expRel, currentEnv());
    }).toThrow(ExperimentalPresetPromotionError);
    expect(existsSync(file)).toBe(false);

    // A row written before the pin stays on disk and is skipped on read.
    writeFileSync(file, `macbook-pro-48g\tbest\t${expRel}\t2026-01-01T00:00:00+0000\n`);
    const resolution = resolvePreset("macbook-pro-48g", "best", currentEnv());
    expect(resolution.rel).not.toBe(expRel);
    expect(resolution.skippedExperimental).toEqual([{ source: "file", rel: expRel }]);
    expect(readPresetOverrides(file)).toHaveLength(1);
  });
});
