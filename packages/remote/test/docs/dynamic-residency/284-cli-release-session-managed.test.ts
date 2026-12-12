// Part of #284
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { expectPins, flat, readOrEmpty, REPO, sectionBody, sectionRe } from "./helpers.js";

const DOC_TEXT = readOrEmpty(join(REPO, "docs/dynamic-residency.md"));
const RESIDENCY_CLI_SRC = readOrEmpty(join(REPO, "packages/cli/src/commands/residency.ts"));

const PREVIEW_LEADING = "`--dry-run` sends one read-only `residencyReleaseSessionPreview` query";
const MANAGED_LEADING = "`--managed` sends the release, or the `--dry-run` preview,";

function affinityParagraphs(): string[] {
  expect(DOC_TEXT).not.toBe("");
  const section = sectionBody(sectionRe("session affinity")) ?? "";
  return section
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");
}

function managedParagraph(): string {
  return affinityParagraphs().find((paragraph) => paragraph.startsWith(MANAGED_LEADING)) ?? "";
}

const PARAGRAPH_SENTENCES = [
  "`--managed` sends the release, or the `--dry-run` preview, to the named authenticated managed agent (pinned HTTPS or tunnel) through `getAuthenticatedAgentClientByName` (`packages/cli/src/dispatcher.ts`), the owner process whose session registry holds the binding.",
  'A node that is not an authenticated managed agent, an agent without pinned HTTPS, or an owner that cannot be reached refuses with `ManagedOwnerUnavailable`: `--json` prints `{ "reason": "ManagedOwnerUnavailable", "node": "<node>" }` on stdout, text mode writes `residency release-session: ManagedOwnerUnavailable: <message>` to stderr, and both exit 1.',
  "The owner's own refusals (`Unavailable`, `SessionNotFound`, `SessionInFlight`, `SessionsUnknown`) pass through unchanged, and the `--yes` refusal still applies before any node is contacted (Part of #284).",
];

describe("#284 CLI release-session managed documentation", () => {
  test("D1: the managed paragraph directly follows the preview paragraph", () => {
    const paragraphs = affinityParagraphs();
    const previewIndex = paragraphs.findIndex((paragraph) => paragraph.startsWith(PREVIEW_LEADING));
    const managedIndex = paragraphs.findIndex((paragraph) => paragraph.startsWith(MANAGED_LEADING));

    expect(previewIndex).toBeGreaterThanOrEqual(0);
    expect(managedIndex).toBe(previewIndex + 1);
  });

  test("D2: session affinity documents the complete managed release-session contract", () => {
    expectPins(flat(managedParagraph()), "release-session managed paragraph", PARAGRAPH_SENTENCES);
  });

  test("D3: residency.ts routes managed release-session failures through the owner refusal", () => {
    expectPins(RESIDENCY_CLI_SRC, "residency.ts", [
      "release-session <sessionId> --yes [--force] [--node <name>] [--json] [--dry-run] [--managed]",
      'reportManagedOwnerUnavailable("release-session"',
    ]);
  });
});
