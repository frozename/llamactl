import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  enclosingBody,
  expectPins,
  flat,
  readOrEmpty,
  REPO,
  sectionBody,
  sectionRe,
} from "./helpers.js";

// Part of #284
// Kills: shipping the release-session CLI dry run undocumented, wiring it to
// the wet mutation, or letting the remote preview drift from the MCP preview's
// typed refusal wording.
const DOC_TEXT = readOrEmpty(join(REPO, "docs/dynamic-residency.md"));
const ROUTER_SRC = readOrEmpty(join(REPO, "packages/remote/src/router.ts"));
const FORCE_UNLOAD_SRC = readOrEmpty(join(REPO, "packages/remote/src/residency/force-unload.ts"));
const RESIDENCY_CLI_SRC = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));
const MCP_RESIDENCY_SRC = readOrEmpty(join(REPO, "packages/mcp/src/tools/residency.ts"));

const PREVIEW_LEADING = "`--dry-run` sends one read-only `residencyReleaseSessionPreview` query";
const REMOTE_PREVIEW_SIGNATURE = "export function previewReleaseResidencySession(";

function affinityParagraphs(): string[] {
  expect(DOC_TEXT).not.toBe("");
  const section = sectionBody(sectionRe("session affinity")) ?? "";
  return section
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");
}

function previewParagraph(): string {
  return affinityParagraphs().find((paragraph) => paragraph.startsWith(PREVIEW_LEADING)) ?? "";
}

const PARAGRAPH_SENTENCES = [
  "`--dry-run` sends one read-only `residencyReleaseSessionPreview` query (`packages/remote/src/router.ts`) to the serving process, which calls `previewReleaseResidencySession` (`packages/remote/src/residency/force-unload.ts`); the preview reads the session registry `snapshot()` and never releases the binding.",
  "`--yes` is not needed, and `--dry-run` wins when both flags are passed.",
  "A successful preview prints two lines: `Release preview: <id> (workload <workload>, <n> in-flight request(s))` and `Mode: dry-run (no session released, nothing stopped)`; a forced preview appends `, forced; their leases stay held` inside the parentheses.",
  "A refusal writes `residency release-session: <reason>: <detail>` to stderr and exits 1.",
  'Unlike the real release, a registry with `releaseSession` but no `snapshot()` refuses the preview as `SessionsUnknown` ("session registry could not preview <id> (no snapshot)").',
  "The `--yes` refusal above applies to the real release only.",
];

const DRIFT_LITERALS = [
  "no session registry installed; nothing to release",
  "the installed session registry does not support per-session release",
  "session registry could not preview ${sessionId} (no snapshot)",
  "no live session ${sessionId} (unknown or idled out)",
  "session registry could not release ${sessionId} (${msg})",
];

describe("#284 CLI release-session dry-run documentation", () => {
  test("D1: the preview paragraph directly follows the release-session paragraph", () => {
    const paragraphs = affinityParagraphs();
    const releaseIndex = paragraphs.findIndex((paragraph) =>
      paragraph.includes("Without `--yes` the CLI refuses"),
    );
    const previewIndex = paragraphs.findIndex((paragraph) => paragraph.startsWith(PREVIEW_LEADING));

    expect(releaseIndex).toBeGreaterThanOrEqual(0);
    expect(previewIndex).toBe(releaseIndex + 1);
  });

  test("D2: session affinity documents the complete CLI dry-run contract", () => {
    expectPins(flat(previewParagraph()), "release-session dry-run paragraph", PARAGRAPH_SENTENCES);
  });

  test("D3: router.ts exposes the preview query through the read-only helper", () => {
    expectPins(ROUTER_SRC, "router.ts", [
      "residencyReleaseSessionPreview",
      "previewReleaseResidencySession(",
    ]);
  });

  test("D4: the remote helper reads snapshot and never mutates sessions or leases", () => {
    const body = enclosingBody(FORCE_UNLOAD_SRC, REMOTE_PREVIEW_SIGNATURE);

    expectPins(body, "previewReleaseResidencySession", [".snapshot("]);
    for (const forbidden of [".releaseSession(", ".forceRelease(", ".acquire(", ".drain"]) {
      expect(body, `previewReleaseResidencySession ${forbidden}`).not.toContain(forbidden);
    }
  });

  test("D5: residency.ts routes the preview query and prints the dry-run mode line", () => {
    expectPins(RESIDENCY_CLI_SRC, "residency.ts", [
      "residencyReleaseSessionPreview.query(",
      "Mode: dry-run (no session released, nothing stopped)",
    ]);
  });

  test("D6 regression guard: the MCP preview carries the shared refusal literals", () => {
    const body = enclosingBody(MCP_RESIDENCY_SRC, "function previewReleaseSession(");

    expectPins(body, "MCP previewReleaseSession", DRIFT_LITERALS);
  });

  test("D7: the remote preview carries the same refusal literals as the MCP preview", () => {
    const body = enclosingBody(FORCE_UNLOAD_SRC, REMOTE_PREVIEW_SIGNATURE);

    expectPins(body, "previewReleaseResidencySession", DRIFT_LITERALS);
  });
});
