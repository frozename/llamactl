// Part of #522: download/checksum/rollback slice: what `llamactl pull` prints and refuses
import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { maybeTuneAfterPull } from "../../../src/autotune.js";
import { resolveEnv } from "../../../src/env.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const S = sectionBody(/^### Reading `llamactl pull` output and refusals/);

function section(): string {
  expect(S, "missing subsection").toBeDefined();
  return flat(S!);
}

const cliPullPath = join(REPO, "packages/cli/src/commands/pull.ts");
const autotunePath = join(REPO, "packages/core/src/autotune.ts");
const pullPath = join(REPO, "packages/core/src/pull.ts");
const directLifecyclePath = join(REPO, "packages/remote/src/residency/direct-lifecycle.ts");

const cliPull = readOrEmpty(cliPullPath);
const autotuneSrc = readOrEmpty(autotunePath);
const pullSrc = readOrEmpty(pullPath);
const directLifecycleSrc = readOrEmpty(directLifecyclePath);

const tmp = mkdtempSync(join(tmpdir(), "llamactl-522-pull-output-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const resolved = {
  ...resolveEnv({
    ...process.env,
    LLAMA_CPP_BIN: tmp,
    LLAMA_CPP_MODELS: tmp,
    LLAMA_CPP_SRC: tmp,
    LOCAL_AI_RUNTIME_DIR: tmp,
  }),
  LLAMA_CPP_BIN: tmp,
  LLAMA_CPP_MODELS: tmp,
  LLAMA_CPP_SRC: tmp,
  LOCAL_AI_RUNTIME_DIR: tmp,
};

const rel = "Pull522-GGUF/pull522-Q4_K_M.gguf";

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

describe("#522 pull output and refusals", () => {
  test("T1: subsection sits between candidate rows and rollback", () => {
    for (const path of [cliPullPath, autotunePath, pullPath, directLifecyclePath]) {
      expect(existsSync(path), `cited path exists: ${path}`).toBe(true);
    }

    const a = doc.indexOf("### What `llamactl pull` does with a candidate row");
    const r = doc.indexOf("### Rolling back a promotion or a pulled candidate");
    const h = doc.indexOf("### Reading `llamactl pull` output and refusals");
    expect(a, "candidate-row subsection present").toBeGreaterThanOrEqual(0);
    expect(r, "rollback subsection present").toBeGreaterThanOrEqual(0);
    expect(h, "after candidate rows").toBeGreaterThan(a);
    expect(h, "before rollback").toBeLessThan(r);
  });

  test("T2: success lines are documented and match the CLI templates", () => {
    expect(cliPull).toContain("`Pulled ${result.rel} (wasMissing=${String(result.wasMissing)}");
    expect(cliPull).toContain(
      "(source=${result.picked.source}, profile=${result.picked.profile}, wasMissing=",
    );
    expect(cliPull).toContain("`Pulled ${result.repo} into ${result.target}\\n`");

    expectNeedles(section(), [
      "`Pulled <rel> (wasMissing=<true|false>)`",
      "`, mmproj=<mmproj>`",
      "`Pulled <rel> (source=<requested|picked>, profile=<profile>, wasMissing=<true|false>)`",
      "`Pulled <repo> into <target>`",
    ]);
  });

  test("T3: tune summary output is documented and gated on the preset bench", () => {
    expect(enclosingBody(cliPull, "function printTuneSummary(")).toContain(
      "} else if (report.preset.ran) {",
    );

    expectNeedles(section(), [
      "`Auto-tuned <rel>: profile=<profile> gen_tps=<gen_ts> prompt_tps=<prompt_ts>`",
      "`Auto-tune skipped: <message>`",
      "`Auto vision bench: prompt_tps=<prompt_tps> gen_tps=<gen_tps> load_ms=<load_ms>`",
      "`Auto vision bench skipped: <message>`",
      "only when the preset bench ran",
    ]);
  });

  test("T4: preset skip messages and the residency gate are documented and enforced", async () => {
    const missingBench = await maybeTuneAfterPull({
      rel,
      wasMissing: true,
      env: {},
      resolved,
      launchRefusal: () => "REFUSED",
    });
    expect(missingBench.preset).toEqual({
      ran: false,
      reason: {
        kind: "bench-binary-missing",
        message: `llama-bench binary not found: ${join(tmp, "llama-bench")}`,
      },
    });

    writeFileSync(join(tmp, "llama-bench"), "");
    const seen: string[] = [];
    const refused = await maybeTuneAfterPull({
      rel,
      wasMissing: true,
      env: {},
      resolved,
      launchRefusal: (r) => {
        seen.push(r);
        return "REFUSED";
      },
    });
    expect(refused.preset).toEqual({
      ran: false,
      reason: { kind: "exclusive-group-occupied", message: "REFUSED" },
    });
    expect(refused.vision.ran).toBe(false);
    expect(seen).toEqual([rel]);

    const gate = enclosingBody(directLifecycleSrc, "export function exclusiveGroupLaunchRefusal(");
    expect(gate).toContain(
      "`residency lifecycle refused ${opts.id} downloaded -> loading: ExclusiveGroupOccupied: exclusive group ${group} is held by ${holder.model} in state ${holder.state}`",
    );
    expect(gate).toContain(
      "`residency lifecycle refused ${opts.id}: profile switch in flight on this node; retry after it settles`",
    );
    expect(gate).toContain(
      "`residency lifecycle refused ${opts.id}: store unavailable (${snapshot.error})`",
    );
    expect(enclosingBody(autotuneSrc, "async function maybeVisionBenchAfterPull(")).toContain(
      'kind: "exclusive-group-occupied", message: refusal',
    );
    expect(cliPull).toContain("launchRefusal: benchLaunchRefusal");

    expectNeedles(section(), [
      "`Model was already on disk`",
      "`LLAMA_CPP_AUTO_TUNE_ON_PULL=off`",
      "`llama-bench binary not found: <path>`",
      "`Tuned launch profile already exists for <rel> (mode=<mode> ctx=<ctx> build=<build>)`",
      "`residency lifecycle refused <rel> downloaded -> loading: ExclusiveGroupOccupied: exclusive group <group> is held by <member> in state <state>`",
      "`residency lifecycle refused <rel>: profile switch in flight on this node; retry after it settles`",
      "`residency lifecycle refused <rel>: store unavailable (<error>)`",
      "the gate's refusal text verbatim",
      "`Auto vision bench skipped:` can carry the same refusal",
    ]);
  });

  test("T5: usage and argument refusals are documented and match the parser", () => {
    const pb = enclosingBody(cliPull, "function parseArgs(");
    expect(pb).toContain('arg.startsWith("--")');
    expect(pb).toContain("else positional.push(arg);");
    expect(pb).not.toContain('startsWith("-")');

    const pbx = enclosingBody(cliPull, "function parseArgsOrExit(");
    expect(pbx).toContain("stream.write(USAGE)");
    expect(pbx).not.toContain("parsed.error)");

    expect(cliPull).toContain("return sub ? 0 : 1;");
    expect(pullSrc).toContain("`Unable to resolve a candidate file for ${opts.repo}`");

    expectNeedles(section(), [
      "an unknown argument that starts with `--` prints the full usage on stderr and exits 1",
      "does not name the flag",
      "any other argument that starts with a single dash (except `-h`) is taken as a positional",
      "`Usage: llamactl pull file <hf-repo> <gguf-file> [--json] [--no-tune]`",
      "`Usage: llamactl pull candidate <hf-repo> [gguf-file] [profile] [--json] [--no-tune]`",
      "`Usage: llamactl pull <hf-repo> [target-dir] [--json]`",
      "`Unable to resolve a candidate file for <repo>`",
    ]);
  });

  test("T6: remote failures are documented and match the CLI error strings", () => {
    expect(cliPull).toContain("pull file: remote call to '");
    expect(cliPull).toContain("pull candidate: remote call to '");
    expect(cliPull).toContain("autotune: remote call to '");

    expectNeedles(section(), [
      "`pull file: remote call to '<node>' failed: <message>`",
      "`pull candidate: remote call to '<node>' failed: <message>`",
      "`autotune: remote call to '<node>' failed: <message>`",
      "still exits 0",
      '`"tune": null`',
    ]);
  });

  test("T7: failed hf downloads skip tuning and --json output is documented", () => {
    const body = enclosingBody(cliPull, "async function runPullFile(");
    const i = body.indexOf("if (result.code !== 0) {");
    const j = body.indexOf("if (!parsed.noTune) {");
    expect(i, "failed-download branch present").toBeGreaterThanOrEqual(0);
    expect(j, "auto-tune branch present").toBeGreaterThanOrEqual(0);
    expect(i, "failure returns before auto-tune").toBeLessThan(j);

    expectNeedles(section(), [
      "no auto-tune runs",
      "prints nothing on stdout",
      "the pull result plus a `tune` key",
      "`{ ...result, tune }`",
    ]);
  });
});
