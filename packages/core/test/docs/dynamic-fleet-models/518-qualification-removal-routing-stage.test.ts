// Part of #518: removal commands report the routing stage left behind.
import { expect, test } from "bun:test";
import { join } from "node:path";

import { enclosingBody, flat, readOrEmpty, REPO, sectionBody } from "./helpers.js";

const cli = readOrEmpty(join(REPO, "packages/cli/src/commands/qualification.ts"));
const S = flat(sectionBody(/^### Reading `llamactl qualification` output/) ?? "");

function expectDocNeedles(needles: readonly string[]): void {
  for (const needle of needles) {
    expect(S, needle).toContain(needle);
  }
}

function expectNeedles(body: string, needles: readonly string[]): void {
  for (const needle of needles) {
    expect(body, needle).toContain(needle);
  }
}

// Kills: the qualification line being undocumented, being read before removal, or unfreeze losing its exemption.
test("documents when removals print qualification=<stage>", () => {
  expectDocNeedles([
    "`qualification=<stage>`",
    "after a successful `unpin` or `unapply`",
    "`unfreeze` never prints it",
  ]);
});

// Kills: the operator documentation losing the routing consequence of the printed stage.
test("documents the routing meaning of the post-removal stage", () => {
  expectDocNeedles(["served only on an exact model pin", "ranked behind healthy routes"]);
});

// Kills: removal output being computed before deletion, freeze gaining a routing line, or the helper losing its experimental/degraded gate.
test("removal command consults the post-removal routing stage", () => {
  const removalBody = enclosingBody(cli, "function removalCommand(");
  expect(removalBody.length).toBeGreaterThan(0);
  expectNeedles(removalBody, ["routingStageLine(", "unfreeze"]);

  const routingBody = enclosingBody(cli, "function routingStageLine(");
  expect(routingBody.length).toBeGreaterThan(0);
  expectNeedles(routingBody, ["qualification=${stage}\\n", '"experimental"', '"degraded"']);
});
