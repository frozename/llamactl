// Part of #284
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  enclosingBody,
  expectPins,
  flat,
  readOrEmpty,
  REPO,
  RESIDENCY_CLI,
  sectionBody,
  SECTIONS,
} from "./helpers.js";

const DOC_TEXT = readOrEmpty(join(REPO, "docs/dynamic-residency.md"));
const residencySrc = readOrEmpty(RESIDENCY_CLI);

const MANAGED_PARAGRAPH_SENTENCES = [
  "`--managed` sends the forced unload, or the `--dry-run` preview, to the named authenticated managed agent (pinned HTTPS or tunnel) through `getAuthenticatedAgentClientByName` (`packages/cli/src/dispatcher.ts`), the owner process whose lease and session registries fence the workload.",
  'A node that is not an authenticated managed agent, an agent without pinned HTTPS, or an owner that cannot be reached refuses with `ManagedOwnerUnavailable`: `--json` prints `{ "reason": "ManagedOwnerUnavailable", "node": "<node>" }` on stdout, text mode writes `residency force-unload: ManagedOwnerUnavailable: <message>` to stderr, and both exit 1.',
  "The owner's own refusals (`Unavailable`, `UnknownWorkload`, `DrainInProgress`, `AlreadyUnloaded` and `StopFailed`) pass through unchanged, and the `--yes` refusal still applies before any node is contacted (Part of #284).",
];

describe("#284 CLI force-unload managed documentation", () => {
  test("D1: the lease section documents the complete managed force-unload contract", () => {
    expect(DOC_TEXT).not.toBe("");
    const leases = flat(sectionBody(SECTIONS.leases) ?? "");

    expectPins(leases, "force-unload managed paragraph", MANAGED_PARAGRAPH_SENTENCES);
  });

  test("D2: residency.ts routes managed force-unload through the owner and documents the flag", () => {
    const body = enclosingBody(residencySrc, "async function runResidencyForceUnload(");

    expectPins(body, "runResidencyForceUnload", [
      "getAuthenticatedAgentClientByName(",
      'reportManagedOwnerUnavailable("force-unload"',
    ]);

    const usage = /const USAGE = `([\s\S]*?)`;/.exec(residencySrc)?.[1] ?? "";
    expect(usage).toContain("[--json] [--dry-run] [--managed]");
  });
});
