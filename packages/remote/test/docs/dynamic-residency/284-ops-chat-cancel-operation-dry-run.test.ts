import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  enclosingBody,
  expectPins,
  flat,
  readOrEmpty,
  REPO,
  sectionBody,
  SECTIONS,
} from "./helpers.js";

// Part of #284
// Kills: documenting or preserving the synthetic `wouldCancel` preview,
// routing the dry run through the wet cancel, or dropping the destructive
// registration.
describe("#284 Ops Chat cancelOperation dry-run preview", () => {
  test("D1 cancel and crash recovery documents the Ops Chat dry-run contract", () => {
    const section = flat(sectionBody(SECTIONS.cancelRecovery) ?? "");
    const paragraph = flat(
      "`llamactl.residency.cancelOperation` is also a mutation-destructive Ops Chat tool (`packages/remote/src/ops-chat/dispatch.ts`); its dry run sends one read-only `residencyCancelOperationPreview` query inside the dispatching process, reports `would-request-cancel` for an owned in-flight switch, and never aborts; the wet run sends one `residencyCancelOperation` mutation inside the dispatching process; a not-found / already-terminal / not-owned-by-this-process result from either route is reported as a failed run with code `cancel_refused` and the payload kept in `result` (Part of #284).",
    );

    expectPins(section, "cancel recovery", [paragraph]);
    expect(section).not.toContain("only previews `wouldCancel`");
  });

  test("D2 the dry run uses the preview query and the wet run still uses the cancel", () => {
    const src = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));
    const body = enclosingBody(src, "async function executeMutationDestructiveTool(");

    expect(body, "executeMutationDestructiveTool signature").not.toBe("");
    expect(body).toContain("caller.residencyCancelOperationPreview({ operationId })");
    expect(body).not.toContain("wouldCancel");
    expect(body).toContain("caller.residencyCancelOperation({ operationId, confirm: true })");
  });

  test("D3 cancelOperation stays registered as mutation-destructive", () => {
    const src = readOrEmpty(join(REPO, "packages/remote/src/ops-chat/dispatch.ts"));

    expect(src).toMatch(
      /name:\s*"llamactl\.residency\.cancelOperation",\s*tier:\s*"mutation-destructive"/,
    );
  });
});
