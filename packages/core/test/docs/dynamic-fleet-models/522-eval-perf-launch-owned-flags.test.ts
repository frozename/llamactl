// Part of #522: eval perf --launch scheme and owned-flag refusals slice.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { existsSync } from "../../../src/safe-fs.js";
import { doc, enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

describe("#522 eval perf launch owned-flag refusals", () => {
  const launchSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf-launch.ts"));
  const evalPerfSrc = readOrEmpty(join(REPO, "packages/cli/src/commands/eval-perf.ts"));
  const lifecycleSrc = readOrEmpty(join(REPO, "packages/eval/src/matrix/lifecycle.ts"));
  const sec = flat(sectionBody(/^### Measured load with --launch/) ?? "");

  const OWNED = [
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
  ] as const;
  const LOOKALIKES = ["--model-draft", "-md", "-ngl", "--ssl-ciphers", "--alias"] as const;
  const SCHEME_SRC =
    "--launch needs an http:// --url (got ${parsed.protocol}); the eval matrix lifecycle starts and probes llama-server over plain HTTP";
  const SCHEME_DOC = SCHEME_SRC.replace("${parsed.protocol}", "<scheme>");
  const OWNED_SRC =
    "--flags cannot carry ${owned} with --launch; the launched llama-server takes its model from --gguf and its plain-HTTP listen address from --url";
  const OWNED_DOC = OWNED_SRC.replace("${owned}", "<flag>");
  const LOOPBACK_DOC =
    "--launch needs a loopback --url (got <host>); the engine is started on this machine";
  const PORT_DOC = "--launch needs an explicit port in --url";
  const CTX_DOC =
    "--ctx cannot be combined with --launch; the launched engine's context size comes from --ctx-size/-c in --flags";
  const CITED = [
    "packages/cli/src/commands/eval-perf-launch.ts",
    "packages/cli/src/commands/eval-perf.ts",
    "packages/eval/src/matrix/lifecycle.ts",
    "packages/cli/test/eval-perf-launch-owned-flags.test.ts",
  ] as const;

  const quoted = (text: string): string => `\`${text}\``;

  // Kills: reordering validation so a missing port or an owned flag masks the
  // plainer scheme/context refusal, or rewording either source string.
  test("guard: validateLaunch keeps scheme before port and ctx before owned flags", () => {
    const body = enclosingBody(launchSrc, "export function validateLaunch(");
    expect(body).toContain(SCHEME_SRC);
    expect(body).toContain(OWNED_SRC);

    const schemeAt = body.indexOf('parsed.protocol !== "http:"');
    const portAt = body.indexOf('parsed.port === ""');
    expect(schemeAt).toBeGreaterThanOrEqual(0);
    expect(portAt).toBeGreaterThanOrEqual(0);
    expect(schemeAt).toBeLessThan(portAt);

    const ctxAt = body.indexOf("--ctx cannot be combined with --launch");
    const ownedAt = body.indexOf("launchOwnedFlag(");
    expect(ctxAt).toBeGreaterThanOrEqual(0);
    expect(ownedAt).toBeGreaterThanOrEqual(0);
    expect(ctxAt).toBeLessThan(ownedAt);
  });

  // Kills: dropping an owned flag, or widening the list to a lookalike flag
  // that does not set the model source or the plain-HTTP listener.
  test("guard: LAUNCH_OWNED_FLAGS lists exactly the owned names and no lookalikes", () => {
    const body = enclosingBody(launchSrc, "export const LAUNCH_OWNED_FLAGS");
    expect(body).not.toBe("");
    for (const flag of OWNED) {
      expect(body, flag).toContain(`"${flag}",`);
    }

    const entries = new Set(
      body
        .split("\n")
        .map((line) => /^"([^"]+)",?$/.exec(line.trim())?.[1])
        .filter((name): name is string => name !== undefined),
    );
    for (const flag of LOOKALIKES) {
      expect(entries.has(flag), flag).toBe(false);
    }
  });

  // Kills: losing equals-value stripping or underscore normalisation, which
  // would let --port=... or --hf_repo bypass the owned-token scan.
  test("guard: ownedFlagName strips values and normalises long-token underscores", () => {
    const body = enclosingBody(launchSrc, "function ownedFlagName(");
    expect(body).toContain('token.startsWith("--")');
    expect(body).toContain('indexOf("=")');
    expect(body).toContain('replaceAll("_", "-")');
    expect(body).toContain('return flag.replaceAll("_", "-");');
  });

  // Kills: reporting the raw token (so --hf_repo would surface as --hf_repo
  // instead of --hf-repo), or scanning to the end and reporting the last
  // owned token instead of returning on the first one in --flags order.
  test("guard: launchOwnedFlag reports the first owned token by its normalised name", () => {
    const body = enclosingBody(launchSrc, "export function launchOwnedFlag(");
    expect(body).not.toBe("");
    expect(body).toContain("for (const token of flags) {");
    expect(body).toContain("const name = ownedFlagName(token);");
    expect(body).toContain("if (LAUNCH_OWNED_FLAGS.includes(name)) return name;");
    expect(body).not.toContain("return token");
    expect(body).not.toMatch(/\b(let|var) /);
    expect(body).not.toMatch(/\.reverse\(|findLast|reduce\(/);
  });

  // Kills: extra launch args being placed before llama.cpp's owned --port,
  // where a repeated later occurrence could not be relied on to move the
  // listener back under --url.
  test("guard: buildLlamaCppBootCommand puts -m, --host and --port before extra args", () => {
    const body = enclosingBody(lifecycleSrc, "function buildLlamaCppBootCommand(");
    const extraAt = body.indexOf("...(model.extra_args ?? [])");
    expect(extraAt).toBeGreaterThanOrEqual(0);
    for (const flag of ["-m", "--host", "--port"]) {
      const flagAt = body.indexOf(`"${flag}"`);
      expect(flagAt, flag).toBeGreaterThanOrEqual(0);
      expect(flagAt, flag).toBeLessThan(extraAt);
    }
  });

  // Kills: the residency gate or health preflight running before launch
  // validation, which would hide deterministic input refusals behind probes.
  test("guard: prepareLaunch validates before the gate and health preflight", () => {
    const body = enclosingBody(evalPerfSrc, "async function prepareLaunch(");
    const validateAt = body.indexOf("validateLaunch(");
    const refusalAt = body.indexOf("launchRefusal(");
    const preflightAt = body.indexOf("preflightLaunch(");
    expect(validateAt).toBeGreaterThanOrEqual(0);
    expect(refusalAt).toBeGreaterThanOrEqual(0);
    expect(preflightAt).toBeGreaterThanOrEqual(0);
    expect(validateAt).toBeLessThan(refusalAt);
    expect(refusalAt).toBeLessThan(preflightAt);
  });

  // Kills: a citation drifting to a file that no longer exists, or deleting
  // the measured-load section the slice pins.
  test("guard: every cited implementation and coverage path exists", () => {
    expect(doc).toContain("### Measured load with --launch");
    for (const path of CITED) {
      expect(existsSync(join(REPO, path)), path).toBe(true);
    }
  });

  // Kills: omitting the scheme or owned-flag refusal text from the operator
  // documentation, or paraphrasing either placeholder form.
  test("red r1: documents the scheme and owned-flag refusal strings", () => {
    expect(sec).toContain(quoted(SCHEME_DOC));
    expect(sec).toContain(quoted(OWNED_DOC));
  });

  // Kills: documenting validation in an order the implementation does not
  // follow, especially port before scheme or owned flags before --ctx.
  test("red r2: documents refusal ordering", () => {
    const loopbackAt = sec.indexOf(quoted(LOOPBACK_DOC));
    const schemeAt = sec.indexOf(quoted(SCHEME_DOC));
    const portAt = sec.indexOf(quoted(PORT_DOC));
    const ctxAt = sec.indexOf(quoted(CTX_DOC));
    const ownedAt = sec.indexOf(quoted(OWNED_DOC));
    expect(loopbackAt, "loopback refusal").toBeGreaterThanOrEqual(0);
    expect(schemeAt, "scheme refusal").toBeGreaterThanOrEqual(0);
    expect(portAt, "port refusal").toBeGreaterThanOrEqual(0);
    expect(ctxAt, "ctx refusal").toBeGreaterThanOrEqual(0);
    expect(ownedAt, "owned refusal").toBeGreaterThanOrEqual(0);
    expect(loopbackAt).toBeLessThan(schemeAt);
    expect(schemeAt).toBeLessThan(portAt);
    expect(ctxAt).toBeLessThan(ownedAt);
  });

  // Kills: documenting only some owned flags, or omitting the legal
  // lookalikes that make the exact-match boundary actionable.
  test("red r3: documents every owned flag and every legal lookalike", () => {
    for (const flag of [...OWNED, ...LOOKALIKES]) {
      expect(sec, flag).toContain(quoted(flag));
    }
  });

  // Kills: losing the implementation and coverage citations an operator needs
  // to audit the list, the ordering, and the owned-token scanner.
  test("red r4: cites the launch implementation, lifecycle ordering, and coverage", () => {
    for (const needle of [
      "(`LAUNCH_OWNED_FLAGS` and `launchOwnedFlag`, `packages/cli/src/commands/eval-perf-launch.ts`)",
      "`buildLlamaCppBootCommand` (`packages/eval/src/matrix/lifecycle.ts`)",
      "`prepareLaunch` (`packages/cli/src/commands/eval-perf.ts`)",
      "Coverage: `packages/cli/test/eval-perf-launch-owned-flags.test.ts`",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });

  // Kills: omitting the scanner semantics that explain repeated-flag
  // behavior, underscores, first-token reporting, value-shaped tokens, and
  // validation before residency or health probing.
  test("red r5: documents owned-flag scan semantics", () => {
    for (const needle of [
      "The scheme check runs before the explicit-port check",
      "`<scheme>` is the URL protocol with its trailing colon",
      "llama.cpp keeps the last value of a repeated flag",
      "`_` is normalised to `-` in `--` tokens",
      "`--hf_repo` refuses as `--hf-repo`",
      "The first owned token is reported",
      "(`--alias --port`) refuses too",
      "before the residency gate and the `/health` preflight",
      "so `https://127.0.0.1:18443` refuses with `(got https:)`",
      "Each token matches by exact name",
      "for `--` names, the inline `--flag=value` form",
      "so a refused launch never reads residency rows or probes the port",
      "the residency gate and the gguf provenance never checked",
    ]) {
      expect(sec, needle).toContain(needle);
    }
  });
});
